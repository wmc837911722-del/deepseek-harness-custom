package main

import (
	"bytes"
	"errors"
	"io"
	"testing"
)

func TestFrames(t *testing.T) {
	var out bytes.Buffer
	n := 0
	resize := func(x, y uint16) error {
		if x != 140 || y != 39 {
			t.Fatal(x, y)
		}
		n++
		return nil
	}
	err := frames(bytes.NewReader([]byte{1, 0, 0, 0, 3, 0xe4, 0xb8, 0xad, 2, 0, 0, 0, 4, 0, 140, 0, 39, 1, 0, 0, 0, 2, 3, 13}), &out, resize)
	if !errors.Is(err, io.EOF) || n != 1 || out.String() != "中\x03\r" {
		t.Fatal(err, n, out.String())
	}
	for _, data := range [][]byte{{1, 0, 0, 0, 7, 1}, {3, 0, 0, 0, 0}, {2, 0, 0, 0, 1}, {1, 0, 16, 0, 1}, {2, 0, 0, 0, 4, 0, 0, 0, 1}} {
		if err := frames(bytes.NewReader(data), io.Discard, resize); err == nil || err == io.EOF {
			t.Fatal("bad frame accepted", data)
		}
	}
}
