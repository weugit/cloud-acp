// Package t3settings edits T3 Code's settings.json in place.
//
// T3 parses settings.json leniently (comments and trailing commas are
// tolerated), watches the file and hot-reloads it. This package therefore never
// re-serializes the whole document: it locates the exact byte span of
// providerInstances.<id> and splices only that span, then re-parses the result
// and checks that every other key is unchanged before atomically replacing the
// original file.
package t3settings

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"github.com/tidwall/jsonc"
)

// EntryID is the only providerInstances key this installer ever writes or removes.
const EntryID = "acpRegistry_cloud_acp_local"

// BackupPrefix is appended to the settings file name for backups.
const BackupPrefix = ".bak-cloud-acp-"

var (
	ErrMalformed = errors.New("settings.json 不是有效的 JSON，已拒绝写入")
	ErrExists    = errors.New("providerInstances 中已存在同名条目")
	ErrNotFound  = errors.New("providerInstances 中没有该条目")
)

// EnvVar mirrors one item of a provider's "environment" array.
type EnvVar struct {
	Name      string `json:"name"`
	Value     string `json:"value"`
	Sensitive bool   `json:"sensitive"`
}

// Entry is the provider instance written for cloud-acp.
type Entry struct {
	Driver      string   `json:"driver"`
	DisplayName string   `json:"displayName"`
	Enabled     bool     `json:"enabled"`
	Environment []EnvVar `json:"environment,omitempty"`
	Config      struct {
		Source      string   `json:"source"`
		CommandPath string   `json:"commandPath"`
		CommandArgs []string `json:"commandArgs"`
	} `json:"config"`
}

// NewEntry builds the cloud-acp entry. env may be nil/empty (omitted when not needed).
func NewEntry(commandPath, scriptPath, vendor string, env []EnvVar) Entry {
	var e Entry
	e.Driver = "acpRegistry"
	e.DisplayName = "cloud-acp"
	e.Enabled = true
	if len(env) > 0 {
		e.Environment = append([]EnvVar(nil), env...)
	}
	e.Config.Source = "local"
	e.Config.CommandPath = commandPath
	if vendor == "" {
		vendor = "smart-router"
	}
	e.Config.CommandArgs = []string{scriptPath, "--vendor", vendor}
	return e
}

// ConflictError carries the existing entry so the UI can show it before asking to overwrite.
type ConflictError struct {
	ID       string
	Existing json.RawMessage
}

func (e *ConflictError) Error() string { return fmt.Sprintf("%v: %s", ErrExists, e.ID) }
func (e *ConflictError) Unwrap() error { return ErrExists }

// Result describes what a write did.
type Result struct {
	Changed    bool   `json:"changed"`
	BackupPath string `json:"backupPath,omitempty"`
	Action     string `json:"action"` // inserted | replaced | removed | unchanged | absent
}

// Parse converts lenient JSON to a generic value. It is exported for tests and the self-test.
func Parse(raw []byte) (map[string]any, error) {
	clean := jsonc.ToJSON(stripBOM(raw))
	var doc map[string]any
	dec := json.NewDecoder(bytes.NewReader(clean))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	if dec.More() {
		return nil, fmt.Errorf("%w: 文件末尾有多余内容", ErrMalformed)
	}
	if doc == nil {
		return nil, fmt.Errorf("%w: 顶层不是对象", ErrMalformed)
	}
	if pi, ok := doc["providerInstances"]; ok {
		if _, isObj := pi.(map[string]any); !isObj {
			return nil, fmt.Errorf("%w: providerInstances 不是对象", ErrMalformed)
		}
	}
	return doc, nil
}

// Get returns the raw (lenient-cleaned) JSON of providerInstances.<id>, or nil.
func Get(raw []byte, id string) (json.RawMessage, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	pi, _ := doc["providerInstances"].(map[string]any)
	v, ok := pi[id]
	if !ok {
		return nil, nil
	}
	b, _ := json.Marshal(v)
	return b, nil
}

// Upsert returns new file bytes with providerInstances.<id> set to entry.
// If the id exists with different content and overwrite is false, a *ConflictError is returned.
func Upsert(raw []byte, id string, entry any, overwrite bool) ([]byte, string, error) {
	before, err := Parse(raw)
	if err != nil {
		return nil, "", err
	}
	entryJSON, err := json.Marshal(entry)
	if err != nil {
		return nil, "", err
	}
	var want any
	_ = json.Unmarshal(entryJSON, &want)

	bom, body := splitBOM(raw)
	clean := jsonc.ToJSON(body)
	nl := detectNewline(body)
	top, err := scanObject(clean, skipWS(clean, 0))
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrMalformed, err)
	}

	var out []byte
	action := ""
	if pm, ok := top.find("providerInstances"); ok {
		pi, err := scanObject(clean, pm.valStart)
		if err != nil {
			return nil, "", fmt.Errorf("%w: %v", ErrMalformed, err)
		}
		if m, ok := pi.find(id); ok {
			existing := before["providerInstances"].(map[string]any)[id]
			if jsonEqual(existing, want) {
				return raw, "unchanged", nil
			}
			if !overwrite {
				ex, _ := json.Marshal(existing)
				return nil, "", &ConflictError{ID: id, Existing: ex}
			}
			indent := lineIndent(body, m.keyStart)
			val := indentJSON(entryJSON, indent, nl)
			out = splice(body, m.valStart, m.valEnd, val)
			action = "replaced"
		} else {
			indent := memberIndent(body, pi, pm.keyStart)
			member := []byte(fmt.Sprintf("%q: %s", id, indentJSON(entryJSON, indent, nl)))
			out = insertMember(body, pi, member, indent, lineIndent(body, pm.keyStart), nl)
			action = "inserted"
		}
	} else {
		indent := memberIndent(body, top, -1)
		obj, _ := json.Marshal(map[string]json.RawMessage{id: entryJSON})
		member := []byte(fmt.Sprintf("%q: %s", "providerInstances", indentJSON(obj, indent, nl)))
		out = insertMember(body, top, member, indent, "", nl)
		action = "inserted"
	}
	out = append(append([]byte{}, bom...), out...)
	if err := verify(before, out, id, want, true); err != nil {
		return nil, "", err
	}
	return out, action, nil
}

// Remove returns new file bytes without providerInstances.<id>.
func Remove(raw []byte, id string) ([]byte, string, error) {
	before, err := Parse(raw)
	if err != nil {
		return nil, "", err
	}
	pi, _ := before["providerInstances"].(map[string]any)
	if _, ok := pi[id]; !ok {
		return raw, "absent", nil
	}
	bom, body := splitBOM(raw)
	clean := jsonc.ToJSON(body)
	top, err := scanObject(clean, skipWS(clean, 0))
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	pm, _ := top.find("providerInstances")
	obj, err := scanObject(clean, pm.valStart)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	out := body
	// Remove every duplicate of id, from the end so earlier offsets stay valid.
	for i := len(obj.members) - 1; i >= 0; i-- {
		m := obj.members[i]
		if m.key != id {
			continue
		}
		start, end := m.keyStart, m.valEnd
		if j := skipWS(clean, end); j < len(clean) && clean[j] == ',' {
			end = j + 1
			if ls := lineStartIfBlank(out, start); ls != start {
				k := end
				for k < len(clean) && (clean[k] == ' ' || clean[k] == '\t') {
					k++
				}
				if k+1 < len(clean) && clean[k] == '\r' && clean[k+1] == '\n' {
					start, end = ls, k+2
				} else if k < len(clean) && clean[k] == '\n' {
					start, end = ls, k+1
				}
			}
		} else if i > 0 {
			// last member: drop the comma after the previous member too
			prevEnd := obj.members[i-1].valEnd
			if j := skipWS(clean, prevEnd); j < len(clean) && clean[j] == ',' {
				start = prevEnd
			}
		} else {
			start, end = obj.open+1, obj.close
		}
		out = splice(out, start, end, nil)
		clean = jsonc.ToJSON(out)
		if i > 0 {
			if obj, err = scanObject(clean, obj.open); err != nil {
				return nil, "", fmt.Errorf("%w: %v", ErrMalformed, err)
			}
		}
	}
	out = append(append([]byte{}, bom...), out...)
	if err := verify(before, out, id, nil, false); err != nil {
		return nil, "", err
	}
	return out, "removed", nil
}

// verify re-parses out and checks that only providerInstances.<id> differs from before.
func verify(before map[string]any, out []byte, id string, want any, present bool) error {
	after, err := Parse(out)
	if err != nil {
		return fmt.Errorf("写入前校验失败：%w", err)
	}
	for k, v := range before {
		if k == "providerInstances" {
			continue
		}
		if !jsonEqual(v, after[k]) {
			return fmt.Errorf("写入前校验失败：顶层键 %q 被改动", k)
		}
	}
	for k := range after {
		if _, ok := before[k]; !ok && k != "providerInstances" {
			return fmt.Errorf("写入前校验失败：出现了新的顶层键 %q", k)
		}
	}
	bp, _ := before["providerInstances"].(map[string]any)
	ap, _ := after["providerInstances"].(map[string]any)
	for k, v := range bp {
		if k == id {
			continue
		}
		if !jsonEqual(v, ap[k]) {
			return fmt.Errorf("写入前校验失败：其他提供方 %q 被改动", k)
		}
	}
	for k := range ap {
		if _, ok := bp[k]; !ok && k != id {
			return fmt.Errorf("写入前校验失败：出现了意外的提供方 %q", k)
		}
	}
	got, ok := ap[id]
	if present != ok {
		return fmt.Errorf("写入前校验失败：条目 %q 存在状态不符", id)
	}
	if present && !jsonEqual(got, want) {
		return fmt.Errorf("写入前校验失败：条目 %q 内容不符", id)
	}
	return nil
}

func jsonEqual(a, b any) bool {
	na, _ := json.Marshal(a)
	nb, _ := json.Marshal(b)
	var x, y any
	_ = json.Unmarshal(na, &x)
	_ = json.Unmarshal(nb, &y)
	return reflect.DeepEqual(x, y)
}

// ---------------------------------------------------------------- file ops

// Store wraps one settings.json path.
type Store struct {
	Path string
	Now  func() time.Time
}

func (s Store) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// Read returns the raw file bytes.
func (s Store) Read() ([]byte, error) { return os.ReadFile(s.Path) }

// Backup copies the current file to settings.json.bak-cloud-acp-<timestamp>.
func (s Store) Backup(raw []byte) (string, error) {
	stamp := s.now().Format("20060102-150405")
	p := s.Path + BackupPrefix + stamp
	for i := 1; ; i++ {
		if _, err := os.Stat(p); errors.Is(err, os.ErrNotExist) {
			break
		}
		p = fmt.Sprintf("%s%s%s-%d", s.Path, BackupPrefix, stamp, i)
	}
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		return "", err
	}
	return p, nil
}

// AtomicWrite writes data to a temp file in the same folder, validates it, then renames it over Path.
func (s Store) AtomicWrite(data []byte) error {
	if _, err := Parse(data); err != nil {
		return err
	}
	dir := filepath.Dir(s.Path)
	mode := os.FileMode(0o600)
	if st, err := os.Stat(s.Path); err == nil {
		mode = st.Mode().Perm()
	}
	var rb [6]byte
	_, _ = rand.Read(rb[:])
	tmp := filepath.Join(dir, filepath.Base(s.Path)+".cloud-acp-"+hex.EncodeToString(rb[:])+".tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	cleanup := func() { _ = os.Remove(tmp) }
	if _, err := f.Write(data); err != nil {
		f.Close()
		cleanup()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		cleanup()
		return err
	}
	if err := f.Close(); err != nil {
		cleanup()
		return err
	}
	check, err := os.ReadFile(tmp)
	if err != nil || !bytes.Equal(check, data) {
		cleanup()
		return fmt.Errorf("临时文件校验失败")
	}
	var renameErr error
	for attempt := 0; attempt < 5; attempt++ {
		renameErr = os.Rename(tmp, s.Path)
		if renameErr == nil {
			return nil
		}
		time.Sleep(time.Duration(attempt+1) * 30 * time.Millisecond)
	}
	cleanup()
	return renameErr
}

// Register upserts the cloud-acp entry with backup + atomic write.
func (s Store) Register(entry Entry, overwrite bool) (Result, error) {
	raw, err := s.Read()
	if err != nil {
		return Result{}, err
	}
	out, action, err := Upsert(raw, EntryID, entry, overwrite)
	if err != nil {
		return Result{}, err
	}
	if action == "unchanged" {
		return Result{Action: action}, nil
	}
	bak, err := s.Backup(raw)
	if err != nil {
		return Result{}, fmt.Errorf("备份失败，未写入：%w", err)
	}
	if err := s.AtomicWrite(out); err != nil {
		return Result{BackupPath: bak}, err
	}
	return Result{Changed: true, BackupPath: bak, Action: action}, nil
}

// Unregister removes only the cloud-acp entry with backup + atomic write.
func (s Store) Unregister() (Result, error) {
	raw, err := s.Read()
	if err != nil {
		return Result{}, err
	}
	out, action, err := Remove(raw, EntryID)
	if err != nil {
		return Result{}, err
	}
	if action == "absent" {
		return Result{Action: action}, nil
	}
	bak, err := s.Backup(raw)
	if err != nil {
		return Result{}, fmt.Errorf("备份失败，未写入：%w", err)
	}
	if err := s.AtomicWrite(out); err != nil {
		return Result{BackupPath: bak}, err
	}
	return Result{Changed: true, BackupPath: bak, Action: action}, nil
}

// Restore atomically puts a backup's bytes back. The backup must belong to this settings file.
func (s Store) Restore(backupPath string) error {
	if !strings.HasPrefix(filepath.Base(backupPath), filepath.Base(s.Path)+BackupPrefix) ||
		filepath.Dir(backupPath) != filepath.Dir(s.Path) {
		return fmt.Errorf("不是本程序为该文件创建的备份：%s", backupPath)
	}
	raw, err := os.ReadFile(backupPath)
	if err != nil {
		return err
	}
	return s.AtomicWrite(raw)
}

// Backups lists this installer's backups, newest last.
func (s Store) Backups() ([]string, error) {
	return filepath.Glob(s.Path + BackupPrefix + "*")
}

// ---------------------------------------------------------------- scanner (on jsonc-cleaned bytes, same offsets as original)

type member struct {
	key              string
	keyStart         int
	valStart, valEnd int // valEnd exclusive
}

type object struct {
	open, close int // offsets of '{' and '}'
	members     []member
}

func (o object) find(key string) (member, bool) {
	var found member
	ok := false
	for _, m := range o.members {
		if m.key == key {
			found, ok = m, true // last one wins, like JSON.parse
		}
	}
	return found, ok
}

func skipWS(b []byte, i int) int {
	for i < len(b) && (b[i] == ' ' || b[i] == '\t' || b[i] == '\n' || b[i] == '\r') {
		i++
	}
	return i
}

func scanObject(b []byte, i int) (object, error) {
	if i >= len(b) || b[i] != '{' {
		return object{}, fmt.Errorf("offset %d: expected object", i)
	}
	o := object{open: i}
	i = skipWS(b, i+1)
	if i < len(b) && b[i] == '}' {
		o.close = i
		return o, nil
	}
	for {
		i = skipWS(b, i)
		if i >= len(b) || b[i] != '"' {
			return o, fmt.Errorf("offset %d: expected key", i)
		}
		ks := i
		ke, err := skipString(b, i)
		if err != nil {
			return o, err
		}
		var key string
		if err := json.Unmarshal(b[ks:ke], &key); err != nil {
			return o, err
		}
		i = skipWS(b, ke)
		if i >= len(b) || b[i] != ':' {
			return o, fmt.Errorf("offset %d: expected ':'", i)
		}
		i = skipWS(b, i+1)
		vs := i
		ve, err := skipValue(b, i)
		if err != nil {
			return o, err
		}
		o.members = append(o.members, member{key: key, keyStart: ks, valStart: vs, valEnd: ve})
		i = skipWS(b, ve)
		if i < len(b) && b[i] == ',' {
			i = skipWS(b, i+1)
			if i < len(b) && b[i] == '}' { // trailing comma (already blanked by jsonc, but be safe)
				o.close = i
				return o, nil
			}
			continue
		}
		if i < len(b) && b[i] == '}' {
			o.close = i
			return o, nil
		}
		return o, fmt.Errorf("offset %d: expected ',' or '}'", i)
	}
}

func skipString(b []byte, i int) (int, error) {
	for j := i + 1; j < len(b); j++ {
		switch b[j] {
		case '\\':
			j++
		case '"':
			return j + 1, nil
		}
	}
	return 0, fmt.Errorf("unterminated string at %d", i)
}

func skipValue(b []byte, i int) (int, error) {
	if i >= len(b) {
		return 0, fmt.Errorf("unexpected end")
	}
	switch b[i] {
	case '"':
		return skipString(b, i)
	case '{', '[':
		depth := 0
		for j := i; j < len(b); j++ {
			switch b[j] {
			case '"':
				e, err := skipString(b, j)
				if err != nil {
					return 0, err
				}
				j = e - 1
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return j + 1, nil
				}
			}
		}
		return 0, fmt.Errorf("unterminated container at %d", i)
	default:
		j := i
		for j < len(b) && !strings.ContainsRune(",}] \t\r\n", rune(b[j])) {
			j++
		}
		if j == i {
			return 0, fmt.Errorf("bad value at %d", i)
		}
		return j, nil
	}
}

// ---------------------------------------------------------------- formatting helpers

func stripBOM(b []byte) []byte { _, body := splitBOM(b); return body }

func splitBOM(b []byte) ([]byte, []byte) {
	if bytes.HasPrefix(b, []byte{0xEF, 0xBB, 0xBF}) {
		return b[:3], b[3:]
	}
	return nil, b
}

func detectNewline(b []byte) string {
	if bytes.Contains(b, []byte("\r\n")) {
		return "\r\n"
	}
	return "\n"
}

func lineIndent(b []byte, pos int) string {
	s := pos
	for s > 0 && b[s-1] != '\n' {
		s--
	}
	e := s
	for e < pos && (b[e] == ' ' || b[e] == '\t') {
		e++
	}
	if e != pos { // something else precedes on this line; no reliable indent
		return ""
	}
	return string(b[s:e])
}

// memberIndent guesses the indentation for a new member of o.
func memberIndent(b []byte, o object, parentKeyStart int) string {
	for i := len(o.members) - 1; i >= 0; i-- {
		if ind := lineIndent(b, o.members[i].keyStart); ind != "" {
			return ind
		}
	}
	base := ""
	if parentKeyStart >= 0 {
		base = lineIndent(b, parentKeyStart)
	}
	return base + "  "
}

func indentJSON(compact []byte, indent, nl string) []byte {
	var buf bytes.Buffer
	if err := json.Indent(&buf, compact, indent, "  "); err != nil {
		return compact
	}
	out := buf.Bytes()
	if nl != "\n" {
		out = bytes.ReplaceAll(out, []byte("\n"), []byte(nl))
	}
	return out
}

func splice(b []byte, start, end int, repl []byte) []byte {
	out := make([]byte, 0, len(b)-(end-start)+len(repl))
	out = append(out, b[:start]...)
	out = append(out, repl...)
	out = append(out, b[end:]...)
	return out
}

func insertMember(b []byte, o object, member []byte, indent, closeIndent, nl string) []byte {
	if len(o.members) == 0 {
		repl := []byte(nl + indent + string(member) + nl + closeIndent)
		return splice(b, o.open+1, o.close, repl)
	}
	last := o.members[len(o.members)-1]
	repl := []byte("," + nl + indent + string(member))
	return splice(b, last.valEnd, last.valEnd, repl)
}

// lineStartIfBlank moves pos back to the start of its line if only whitespace precedes it.
func lineStartIfBlank(b []byte, pos int) int {
	s := pos
	for s > 0 && (b[s-1] == ' ' || b[s-1] == '\t') {
		s--
	}
	if s == 0 || b[s-1] == '\n' {
		return s
	}
	return pos
}
