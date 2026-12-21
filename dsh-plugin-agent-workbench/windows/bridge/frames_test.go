package main

import (
	"bytes"
	"encoding/binary"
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

func dataFrame(data []byte) []byte {
	header := []byte{1, 0, 0, 0, 0}
	binary.BigEndian.PutUint32(header[1:], uint32(len(data)))
	return append(header, data...)
}

func TestFramesMixedSizes(t *testing.T) {
	var input, expected, output bytes.Buffer
	// Exercise the short-key, reusable and large-paste paths in one session.
	sizes := []int{0, 1, 5, 6, 4096, 4097, 1 << 20, 8, 1}
	for i, size := range sizes {
		data := bytes.Repeat([]byte{byte(i + 1)}, size)
		input.Write(dataFrame(data))
		expected.Write(data)
		input.Write([]byte{2, 0, 0, 0, 4, 0, 1, 3, 232})
	}
	// A truncated final frame must never leak a partial paste to ConPTY.
	input.Write([]byte{1, 0, 0, 0, 5, 'x', 'y'})
	n := 0
	err := frames(&input, &output, func(cols, rows uint16) error {
		if cols != 1 || rows != 1000 {
			t.Fatal(cols, rows)
		}
		n++
		return nil
	})
	if !errors.Is(err, io.ErrUnexpectedEOF) || n != len(sizes) || !bytes.Equal(expected.Bytes(), output.Bytes()) {
		t.Fatal(err, n, expected.Len(), output.Len())
	}
}

func BenchmarkFrames(b *testing.B) {
	for _, tc := range []struct {
		name  string
		frame []byte
	}{
		{"Key", dataFrame([]byte("中"))},
		{"SmallPaste", dataFrame(bytes.Repeat([]byte("x"), 128))},
		{"Resize", []byte{2, 0, 0, 0, 4, 0, 140, 0, 39}},
		{"LargePaste", dataFrame(bytes.Repeat([]byte("x"), 64<<10))},
	} {
		b.Run(tc.name, func(b *testing.B) {
			// One operation is a session of 64 frames, excluding fixture creation.
			input := bytes.Repeat(tc.frame, 64)
			var reader bytes.Reader
			resize := func(uint16, uint16) error { return nil }
			b.ReportAllocs()
			b.SetBytes(int64(len(input)))
			for b.Loop() {
				reader.Reset(input)
				if err := frames(&reader, io.Discard, resize); err != io.EOF {
					b.Fatal(err)
				}
			}
		})
	}
}
