// One supervised process tree per session. Windows 10 1809+, x64 or arm64.
package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	w "golang.org/x/sys/windows"
)

const (
	jobListAttribute = 0x2000d // PROC_THREAD_ATTRIBUTE_JOB_LIST
	failed           = 125
)

func jobObject() (w.Handle, error) {
	job, err := w.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	var limits w.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = w.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = w.SetInformationJobObject(job, w.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		w.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

// Assign at creation, before the child can start any helpers. Closing the
// bridge also closes the last job handle if the desktop is forcibly stopped.
func start(job, console w.Handle, stdin, stdout *os.File, args []string) (w.Handle, error) {
	app, err := w.UTF16PtrFromString(args[0])
	if err != nil {
		return 0, err
	}
	line, err := w.UTF16PtrFromString(w.ComposeCommandLine(args))
	if err != nil {
		return 0, err
	}
	attrs, err := w.NewProcThreadAttributeList(2)
	if err != nil {
		return 0, err
	}
	defer attrs.Delete()
	if err = attrs.Update(jobListAttribute, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return 0, err
	}
	var startup w.StartupInfoEx
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.ProcThreadAttributeList = attrs.List()
	// With redirected bridge stdio Windows can duplicate the pipe handles
	// into a ConPTY child even if bInheritHandles is false. Explicit null
	// standard handles let ConPTY provide all three console handles instead.
	// https://github.com/microsoft/terminal/issues/11276
	startup.Flags = w.STARTF_USESTDHANDLES
	flags := uint32(w.EXTENDED_STARTUPINFO_PRESENT)
	if console != 0 {
		// HPCON is passed by value, unlike the other attributes.
		update := w.NewLazySystemDLL("kernel32.dll").NewProc("UpdateProcThreadAttribute")
		ok, _, err := update.Call(uintptr(unsafe.Pointer(attrs.List())), 0, w.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, uintptr(console), unsafe.Sizeof(console), 0, 0)
		if ok == 0 {
			return 0, err
		}
	} else {
		flags |= w.CREATE_NO_WINDOW
		handles := []w.Handle{w.Handle(stdin.Fd()), w.Handle(stdout.Fd()), w.Handle(os.Stderr.Fd())}
		for _, h := range handles {
			if err = w.SetHandleInformation(h, w.HANDLE_FLAG_INHERIT, w.HANDLE_FLAG_INHERIT); err != nil {
				return 0, err
			}
		}
		startup.StdInput, startup.StdOutput, startup.StdErr = handles[0], handles[1], handles[2]
		if err = attrs.Update(w.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), uintptr(len(handles))*unsafe.Sizeof(handles[0])); err != nil {
			return 0, err
		}
	}
	var child w.ProcessInformation
	err = w.CreateProcess(app, line, nil, nil, console == 0, flags, nil, nil, &startup.StartupInfo, &child)
	runtime.KeepAlive(attrs)
	if err != nil {
		return 0, err
	}
	w.CloseHandle(child.Thread)
	return child.Process, nil
}

func run() (int, error) {
	if len(os.Args) < 6 {
		return failed, invalid
	}
	tty := os.Args[1] == "pty"
	raw := os.Args[1] == "raw"
	pid, err := strconv.ParseUint(os.Args[2], 10, 32)
	program := os.Args[5]
	if err != nil || pid == 0 || (!tty && !raw && os.Args[1] != "chat") || !filepath.IsAbs(program) || !strings.EqualFold(filepath.Ext(program), ".exe") {
		return failed, invalid
	}
	parent, err := w.OpenProcess(w.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return failed, err
	}
	defer w.CloseHandle(parent)
	job, err := jobObject()
	if err != nil {
		return failed, err
	}
	defer w.CloseHandle(job)
	stop, err := w.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return failed, err
	}
	// This event lives until process exit. An input thread may outlive run.
	input, writer, err := os.Pipe()
	if err != nil {
		return failed, err
	}
	defer input.Close()
	defer writer.Close()
	reader, output, err := os.Pipe()
	if err != nil {
		return failed, err
	}
	defer reader.Close()
	defer output.Close()
	var console w.Handle
	var mu sync.Mutex
	if tty {
		cols, e1 := strconv.Atoi(os.Args[3])
		rows, e2 := strconv.Atoi(os.Args[4])
		if e1 != nil || e2 != nil || cols < 1 || cols > 1000 || rows < 1 || rows > 1000 || w.RtlGetVersion().BuildNumber < 17763 {
			return failed, invalid
		}
		coord := w.Coord{X: int16(cols), Y: int16(rows)}
		if err = w.CreatePseudoConsole(coord, w.Handle(input.Fd()), w.Handle(output.Fd()), 0, &console); err != nil {
			return failed, err
		}
	}
	// Keep the reader running through ClosePseudoConsole, which may write final output.
	drained := make(chan struct{})
	go func() {
		if _, err := io.Copy(os.Stdout, reader); err != nil {
			w.SetEvent(stop)
			io.Copy(io.Discard, reader)
		}
		close(drained)
	}()
	child, err := start(job, console, input, output, os.Args[5:])
	input.Close()
	output.Close()
	if err != nil {
		if tty {
			w.ClosePseudoConsole(console)
		}
		return failed, err
	}
	defer w.CloseHandle(child)
	go func() {
		if tty {
			frames(os.Stdin, writer, func(cols, rows uint16) error {
				mu.Lock()
				defer mu.Unlock()
				if console == 0 {
					return io.EOF
				}
				return w.ResizePseudoConsole(console, w.Coord{X: int16(cols), Y: int16(rows)})
			})
		} else {
			_, err := io.Copy(writer, os.Stdin)
			// In raw mode stdin EOF completes a request (codex exec and
			// catalog), not the child. Parent death and Job closure still
			// supervise the whole tree, including the optional Node wrapper.
			if raw && err == nil {
				writer.Close()
				return
			}
		}
		w.SetEvent(stop)
	}()
	// An input write can block indefinitely if a CLI no longer reads stdin.
	// The parent's process handle remains observable independently of stdio.
	_, err = w.WaitForMultipleObjects([]w.Handle{child, parent, stop}, false, w.INFINITE)
	if err != nil {
		return failed, err
	}
	if err = w.TerminateJobObject(job, 1); err != nil {
		return failed, err
	}
	if _, err = w.WaitForSingleObject(child, w.INFINITE); err != nil {
		return failed, err
	}
	var exit uint32
	if err = w.GetExitCodeProcess(child, &exit); err != nil {
		return failed, err
	}
	// Drain ordinary descendants before reporting completion. The last job
	// handle is never inherited. On abnormal exit Windows closes it for us.
	var stats struct {
		Times                         [4]int64
		Faults, Total, Active, Exited uint32
	}
	for {
		if err = w.QueryInformationJobObject(job, w.JobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&stats)), uint32(unsafe.Sizeof(stats)), nil); err != nil {
			return failed, err
		}
		if stats.Active == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if tty {
		mu.Lock()
		w.ClosePseudoConsole(console)
		console = 0
		mu.Unlock()
	}
	<-drained
	return int(exit), nil
}

func main() {
	code, err := run()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Windows session could not be started or drained")
	}
	os.Exit(code)
}
