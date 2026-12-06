// Package secrets stores sensitive values encrypted at rest in cloud-acp's own
// secrets directory (<CLOUD_ACP_HOME or ~/.cloud-acp>/secrets). On Windows the
// encrypter is DPAPI (CryptProtectData, current-user scope) called through pure-Go
// syscalls, so the build stays CGO-free. Tests use a fake encrypter.
package secrets

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Encrypter protects bytes for the current user.
type Encrypter interface {
	Name() string
	Encrypt(plain []byte) ([]byte, error)
	Decrypt(blob []byte) ([]byte, error)
}

// ErrUnsupported is returned when no OS-backed encrypter exists (non-Windows builds).
var ErrUnsupported = errors.New("当前系统不支持 DPAPI 加密")

const magic = "CLOUDACP-SECRET1\n"

var validName = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,96}$`)

// ResolveHome mirrors cloud-acp's resolveCloudAcpHome(): CLOUD_ACP_HOME or ~/.cloud-acp.
func ResolveHome(getenv func(string) string, homeDir string) string {
	raw := getenv("CLOUD_ACP_HOME")
	if raw == "" {
		raw = "~/.cloud-acp"
	}
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
		return filepath.Join(homeDir, raw[1:])
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return raw
	}
	return abs
}

// Store is a directory of encrypted values, one file per name.
type Store struct {
	Dir string
	Enc Encrypter
}

func (s Store) path(name string) (string, error) {
	if !validName.MatchString(name) || strings.Contains(name, "..") {
		return "", fmt.Errorf("非法的密钥名：%q", name)
	}
	return filepath.Join(s.Dir, name+".bin"), nil
}

// Put encrypts and atomically writes a value.
func (s Store) Put(name string, value []byte) error {
	p, err := s.path(name)
	if err != nil {
		return err
	}
	if s.Enc == nil {
		return ErrUnsupported
	}
	blob, err := s.Enc.Encrypt(value)
	if err != nil {
		return err
	}
	if bytes.Contains(blob, value) && len(value) > 3 {
		return errors.New("加密器返回了明文，拒绝写入")
	}
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}
	var rb [6]byte
	_, _ = rand.Read(rb[:])
	tmp := p + "." + hex.EncodeToString(rb[:]) + ".tmp"
	data := append([]byte(magic+s.Enc.Name()+"\n"), blob...)
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Get reads and decrypts a value.
func (s Store) Get(name string) ([]byte, error) {
	p, err := s.path(name)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	if !bytes.HasPrefix(data, []byte(magic)) {
		return nil, errors.New("密钥文件格式不正确")
	}
	rest := data[len(magic):]
	i := bytes.IndexByte(rest, '\n')
	if i < 0 || s.Enc == nil || string(rest[:i]) != s.Enc.Name() {
		return nil, errors.New("密钥文件使用了其他加密方式")
	}
	return s.Enc.Decrypt(rest[i+1:])
}

// Delete removes a value; missing is not an error.
func (s Store) Delete(name string) error {
	p, err := s.path(name)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// List returns stored names.
func (s Store) List() []string {
	m, _ := filepath.Glob(filepath.Join(s.Dir, "*.bin"))
	out := make([]string, 0, len(m))
	for _, f := range m {
		out = append(out, strings.TrimSuffix(filepath.Base(f), ".bin"))
	}
	sort.Strings(out)
	return out
}
