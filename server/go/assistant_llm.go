package main

// =============================================================================
// assistant_llm.go - the Assistant's language model, behind one small interface.
// =============================================================================
//
// The rest of the Assistant knows only LLM.Chat and the types below: nothing
// of any provider. The first (and today only) adapter speaks the "OpenAI
// compatible" chat-completions format with tools, which most providers and
// gateways accept; changing model or provider is the base URL, the key and
// the model name in Admin › Assistant. Another format = one more adapter.
//
// Two ways out, as Admin › Assistant picks (asstConfig.Mode):
//   - an API key: the admin's base URL, through bmControl (api_bookmarks.go):
//     public addresses only, never this server or the LAN;
//   - the ChatGPT plan: the bridge on this server (asstBridgeURL), through
//     asstBridgeControl: 127.0.0.1 and the bridge's port, nothing else. The
//     bridge holds the ChatGPT sign-in; Nayive sends it no key.
// No redirect is followed, so the key never travels to an address nobody typed.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// LLMMessage is one turn. Role: "system", "user", "assistant" or "tool".
// An assistant turn may ask for tools (ToolCalls); a tool turn answers one
// of them (ToolCallID).
type LLMMessage struct {
	Role       string
	Content    string
	ToolCalls  []LLMToolCall
	ToolCallID string
}

// LLMToolCall is the model asking for one tool. Args is JSON text, as the
// model wrote it.
type LLMToolCall struct {
	ID   string
	Name string
	Args string
}

// LLMTool is a tool offered to the model: Params is its JSON Schema.
type LLMTool struct {
	Name   string
	Desc   string
	Params any
}

// LLMReply is the model's answer: text, tool calls, or both, and what it cost.
type LLMReply struct {
	Text      string
	ToolCalls []LLMToolCall
	InTokens  int64
	OutTokens int64
}

// LLM is any language model the Assistant can talk to.
type LLM interface {
	Chat(ctx context.Context, msgs []LLMMessage, tools []LLMTool) (LLMReply, error)
}

const (
	asstLLMTimeout = 2 * time.Minute
	asstLLMMaxBody = 4 << 20 // bytes of an answer read at most
)

// asstHTTP is the Assistant's one client for the outside: the model, and the
// weather (assistant_tools.go).
var asstHTTP = &http.Client{
	Timeout: asstLLMTimeout,
	Transport: &http.Transport{
		Proxy:                 nil, // never an environment proxy: it would dial for us
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, Control: bmControl}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: asstLLMTimeout,
		MaxIdleConns:          8,
		IdleConnTimeout:       60 * time.Second,
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// The bridge: openai-api-server-via-codex (github.com/hotchpotch/...), run
// by the admin on this server with its defaults (127.0.0.1:18080). It speaks
// the same "OpenAI compatible" format, on the admin's ChatGPT plan.
const (
	asstBridgeHost = "127.0.0.1"
	asstBridgePort = "18080"
	asstBridgeURL  = "http://" + asstBridgeHost + ":" + asstBridgePort + "/v1"
)

// asstBridgeControl lets the bridge client dial only the bridge.
func asstBridgeControl(network, address string, _ syscall.RawConn) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	if host != asstBridgeHost || port != asstBridgePort {
		return fmt.Errorf("%w: only the bridge (%s:%s)", errBmRefused, asstBridgeHost, asstBridgePort)
	}
	return nil
}

// asstBridgeHTTP is the client for the bridge alone.
var asstBridgeHTTP = &http.Client{
	Timeout: asstLLMTimeout,
	Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, Control: asstBridgeControl}).DialContext,
		ResponseHeaderTimeout: asstLLMTimeout,
		MaxIdleConns:          4,
		IdleConnTimeout:       60 * time.Second,
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// asstBridgeUp: the bridge answers its /healthz now. It starts only with a
// valid ChatGPT sign-in, so up also means signed in when it started.
func asstBridgeUp(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(asstBridgeURL, "/v1")+"/healthz", nil)
	if err != nil {
		return false
	}
	resp, err := asstBridgeHTTP.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

// asstLLMError is a refusal by the provider or the bridge: its HTTP status,
// its error code when it gave one, and when to try again (429 + Retry-After).
type asstLLMError struct {
	Status int
	Code   string
	Text   string
	Until  time.Time // zero: not said
}

func (e *asstLLMError) Error() string { return fmt.Sprintf("llm: HTTP %d: %s", e.Status, e.Text) }

// openAILLM is the "OpenAI compatible" adapter: POST <base>/chat/completions.
type openAILLM struct {
	base   string // e.g. https://api.example.com/v1, no trailing slash
	key    string // may be empty (a gateway, the bridge)
	model  string
	client *http.Client // asstHTTP, or asstBridgeHTTP for the bridge
}

func (m openAILLM) hc() *http.Client {
	if m.client != nil {
		return m.client
	}
	return asstHTTP
}

// Models is the provider's list of model names (GET <base>/models), sorted.
func (m openAILLM) Models(ctx context.Context) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.base+"/models", nil)
	if err != nil {
		return nil, err
	}
	if m.key != "" {
		req.Header.Set("Authorization", "Bearer "+m.key)
	}
	resp, err := m.hc().Do(req)
	if err != nil {
		return nil, fmt.Errorf("models: %w", asstScrub(err, m.key))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, asstLLMMaxBody))
	if err != nil {
		return nil, fmt.Errorf("models: %w", asstScrub(err, m.key))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("models: HTTP %d: %s", resp.StatusCode, asstScrub(errors.New(asstErrText(data)), m.key))
	}
	var got struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &got); err != nil {
		return nil, errors.New("models: the answer is not JSON")
	}
	names := make([]string, 0, len(got.Data))
	for _, d := range got.Data {
		if d.ID != "" {
			names = append(names, d.ID)
		}
	}
	slices.Sort(names)
	return slices.Compact(names), nil
}

// asstBaseURL checks and tidies an admin-typed base URL: http(s), a host, no
// query, no user:password. "" when it is none of that.
func asstBaseURL(raw string) string {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return ""
	}
	return raw
}

type oaiToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type oaiMessage struct {
	Role       string        `json:"role"`
	Content    *string       `json:"content"`
	ToolCalls  []oaiToolCall `json:"tool_calls,omitempty"`
	ToolCallID string        `json:"tool_call_id,omitempty"`
}

func (m openAILLM) Chat(ctx context.Context, msgs []LLMMessage, tools []LLMTool) (LLMReply, error) {
	var out LLMReply
	body := map[string]any{"model": m.model}
	list := make([]oaiMessage, 0, len(msgs))
	for _, msg := range msgs {
		om := oaiMessage{Role: msg.Role, ToolCallID: msg.ToolCallID}
		text := msg.Content
		// An assistant turn that only asks for tools has no text: null, as
		// the format wants, not "".
		if !(msg.Role == "assistant" && text == "" && len(msg.ToolCalls) > 0) {
			om.Content = &text
		}
		for _, c := range msg.ToolCalls {
			tc := oaiToolCall{ID: c.ID, Type: "function"}
			tc.Function.Name, tc.Function.Arguments = c.Name, c.Args
			om.ToolCalls = append(om.ToolCalls, tc)
		}
		list = append(list, om)
	}
	body["messages"] = list
	if len(tools) > 0 {
		defs := make([]map[string]any, 0, len(tools))
		for _, t := range tools {
			defs = append(defs, map[string]any{"type": "function", "function": map[string]any{
				"name": t.Name, "description": t.Desc, "parameters": t.Params}})
		}
		body["tools"] = defs
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return out, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.base+"/chat/completions", bytes.NewReader(raw))
	if err != nil {
		return out, err
	}
	req.Header.Set("Content-Type", "application/json")
	if m.key != "" {
		req.Header.Set("Authorization", "Bearer "+m.key)
	}
	resp, err := m.hc().Do(req)
	if err != nil {
		return out, fmt.Errorf("llm: %w", asstScrub(err, m.key))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, asstLLMMaxBody+1))
	if err != nil {
		return out, fmt.Errorf("llm: %w", asstScrub(err, m.key))
	}
	if len(data) > asstLLMMaxBody {
		return out, errors.New("llm: the answer is too big")
	}
	if resp.StatusCode != http.StatusOK {
		e := &asstLLMError{Status: resp.StatusCode, Code: asstErrCode(data),
			Text: asstScrub(errors.New(asstErrText(data)), m.key).Error()}
		if s, err := strconv.ParseFloat(strings.TrimSpace(resp.Header.Get("Retry-After")), 64); err == nil && s > 0 && s < 1e7 {
			e.Until = time.Now().Add(time.Duration(s * float64(time.Second)))
		} else if t, err := http.ParseTime(resp.Header.Get("Retry-After")); err == nil {
			e.Until = t
		}
		return out, e
	}
	var got struct {
		Choices []struct {
			Message struct {
				Content   *string       `json:"content"`
				ToolCalls []oaiToolCall `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			Prompt     int64 `json:"prompt_tokens"`
			Completion int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(data, &got); err != nil {
		return out, errors.New("llm: the answer is not JSON")
	}
	out.InTokens, out.OutTokens = got.Usage.Prompt, got.Usage.Completion
	if len(got.Choices) == 0 {
		return out, errors.New("llm: the answer has no choices")
	}
	msg := got.Choices[0].Message
	if msg.Content != nil {
		out.Text = *msg.Content
	}
	for i, c := range msg.ToolCalls {
		id := c.ID
		if id == "" {
			id = fmt.Sprintf("call_%d", i)
		}
		out.ToolCalls = append(out.ToolCalls, LLMToolCall{ID: id, Name: c.Function.Name, Args: c.Function.Arguments})
	}
	return out, nil
}

// asstErrText is the provider's own words for a refusal, short.
func asstErrText(data []byte) string {
	var e struct {
		Error any `json:"error"`
	}
	text := strings.TrimSpace(string(data))
	if json.Unmarshal(data, &e) == nil && e.Error != nil {
		switch v := e.Error.(type) {
		case string:
			text = v
		case map[string]any:
			if m, ok := v["message"].(string); ok {
				text = m
			}
		}
	}
	return ellipsisAt(text, 300)
}

// asstErrCode is the "code" of an OpenAI-style error answer, "" when none.
func asstErrCode(data []byte) string {
	var e struct {
		Error struct {
			Code any `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &e) != nil {
		return ""
	}
	if c, ok := e.Error.Code.(string); ok {
		return c
	}
	return ""
}

// asstScrub takes the key out of an error's text, should anything echo it.
func asstScrub(err error, key string) error {
	if err == nil || key == "" || !strings.Contains(err.Error(), key) {
		return err
	}
	return errors.New(strings.ReplaceAll(err.Error(), key, "***"))
}

// ellipsisAt cuts text to n runes, with "…" when it was longer.
func ellipsisAt(text string, n int) string {
	r := []rune(text)
	if len(r) <= n {
		return text
	}
	return string(r[:n]) + "…"
}
