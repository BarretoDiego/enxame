//go:build unix

package nodeagent

import "syscall"

// DiskStats returns available and total bytes on the filesystem containing path.
func DiskStats(path string) (freeBytes, totalBytes uint64, err error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	bsize := uint64(st.Bsize)
	return st.Bavail * bsize, st.Blocks * bsize, nil
}
