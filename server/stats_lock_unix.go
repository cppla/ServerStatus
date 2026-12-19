//go:build unix && !aix

package main

import "golang.org/x/sys/unix"

func tryStatsLock(fd uintptr) error {
	err := unix.Flock(int(fd), unix.LOCK_EX|unix.LOCK_NB)
	if err == unix.EWOULDBLOCK {
		return errStatsLocked
	}
	return err
}
