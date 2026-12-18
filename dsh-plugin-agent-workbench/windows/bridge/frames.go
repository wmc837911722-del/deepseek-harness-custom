package main

import (
	"encoding/binary"
	"errors"
	"io"
)

var invalid = errors.New("invalid workbench terminal frame")

// Chat is raw stdio. Only ConPTY input carries size and data frames.
// Bound allocations before reading any payload.
func frames(in io.Reader, out io.Writer, resize func(uint16, uint16) error) error {
	var header [5]byte
	for {
		if _, err := io.ReadFull(in, header[:]); err != nil {
			return err
		}
		size := binary.BigEndian.Uint32(header[1:])
		switch header[0] {
		case 1:
			if size > 1<<20 {
				return invalid
			}
			payload := make([]byte, size)
			if _, err := io.ReadFull(in, payload); err != nil {
				return io.ErrUnexpectedEOF
			}
			if _, err := out.Write(payload); err != nil {
				return err
			}
		case 2:
			if size != 4 {
				return invalid
			}
			var b [4]byte
			if _, err := io.ReadFull(in, b[:]); err != nil {
				return io.ErrUnexpectedEOF
			}
			cols, rows := binary.BigEndian.Uint16(b[:2]), binary.BigEndian.Uint16(b[2:])
			if cols < 1 || cols > 1000 || rows < 1 || rows > 1000 {
				return invalid
			}
			if err := resize(cols, rows); err != nil {
				return err
			}
		default:
			return invalid
		}
	}
}
