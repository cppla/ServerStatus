package main

import "golang.org/x/sys/unix"

func tryStatsLock(fd uintptr) error {
	err := unix.FcntlFlock(fd, unix.F_SETLK, &unix.Flock_t{Type: unix.F_WRLCK})
	if err == unix.EAGAIN || err == unix.EACCES {
		return errStatsLocked
	}
	return err
}
