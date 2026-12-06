//go:build !windows

package secrets

// Default has no OS-backed encrypter outside Windows; the installer only ships for Windows.
func Default() (Encrypter, error) { return nil, ErrUnsupported }
