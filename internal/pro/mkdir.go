package pro

import "os"

func mkdir(dir string) error { return os.MkdirAll(dir, 0o700) }
