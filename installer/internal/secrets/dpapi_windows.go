//go:build windows

package secrets

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var entropy = []byte("cloud-acp-installer/v1")

type dpapi struct{}

// Default returns the DPAPI encrypter (current user scope).
func Default() (Encrypter, error) { return dpapi{}, nil }

func (dpapi) Name() string { return "dpapi-user" }

func blob(b []byte) *windows.DataBlob {
	if len(b) == 0 {
		return &windows.DataBlob{}
	}
	return &windows.DataBlob{Size: uint32(len(b)), Data: &b[0]}
}

func take(out *windows.DataBlob) []byte {
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return append([]byte(nil), unsafe.Slice(out.Data, out.Size)...)
}

func (dpapi) Encrypt(plain []byte) ([]byte, error) {
	var out windows.DataBlob
	name, _ := windows.UTF16PtrFromString("cloud-acp")
	const uiForbidden = 0x1
	if err := windows.CryptProtectData(blob(plain), name, blob(entropy), 0, nil, uiForbidden, &out); err != nil {
		return nil, err
	}
	return take(&out), nil
}

func (dpapi) Decrypt(b []byte) ([]byte, error) {
	var out windows.DataBlob
	const uiForbidden = 0x1
	if err := windows.CryptUnprotectData(blob(b), nil, blob(entropy), 0, nil, uiForbidden, &out); err != nil {
		return nil, err
	}
	return take(&out), nil
}
