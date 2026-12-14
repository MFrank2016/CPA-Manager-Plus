//go:build windows

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowsSupervisorConfig struct {
	Paths        nativePathsAndAddrs
	Bins         windowsNativeBinaries
	GatewayDir   string
	RuntimeToken string
	EnvMap       map[string]string
	Timings      TimingConfig
	Stdout       io.Writer
	Stderr       io.Writer
}

type windowsChildSpec struct {
	Name       string
	Prefix     string
	Executable string
	Dir        string
	Env        []string
	PIDFile    string
}

type windowsJobObject struct {
	handle windows.Handle
}

func newWindowsKillOnCloseJob() (*windowsJobObject, error) {
	h, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("CreateJobObject: %w", err)
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(
		h,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	if err != nil {
		_ = windows.CloseHandle(h)
		return nil, fmt.Errorf("SetInformationJobObject: %w", err)
	}
	return &windowsJobObject{handle: h}, nil
}

func (j *windowsJobObject) AssignPID(pid int) error {
	if j == nil || j.handle == 0 || pid <= 0 {
		return nil
	}
	proc, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(proc) }()
	return windows.AssignProcessToJobObject(j.handle, proc)
}

func (j *windowsJobObject) Close() error {
	if j == nil || j.handle == 0 {
		return nil
	}
	err := windows.CloseHandle(j.handle)
	j.handle = 0
	return err
}

type windowsManagedService struct {
	spec windowsChildSpec

	mu        sync.Mutex
	cmd       *exec.Cmd
	pid       int
	doneCh    chan struct{}
	stopping  bool
}

func (s *windowsManagedService) currentPID() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pid
}

func (s *windowsManagedService) stop(timeout time.Duration) {
	s.mu.Lock()
	s.stopping = true
	cmd := s.cmd
	s.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
	select {
	case <-s.doneCh:
	case <-time.After(timeout):
	}
}

func runWindowsSupervisor(ctx context.Context, cfg windowsSupervisorConfig) error {
	job, err := newWindowsKillOnCloseJob()
	if err != nil {
		return err
	}
	defer func() { _ = job.Close() }()

	runDir := cfg.Paths.RunDir
	stopFile := filepath.Join(runDir, "launcher.stop")
	_ = os.Remove(stopFile)
	removeWindowsRunStateFiles(runDir)
	_ = writeAtomicPrivateFile(filepath.Join(runDir, "cpa.address"), []byte(cfg.Paths.RuntimeCPAAddr+"\n"), 0o600)
	_ = writeAtomicPrivateFile(filepath.Join(runDir, "launcher.drain"), []byte(fmt.Sprintf("%d\n", int(cfg.Timings.DrainTimeout.Seconds()))), 0o600)
	_ = writeAtomicPrivateFile(cfg.Paths.PIDFile, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600)

	defer func() {
		removeWindowsRunStateFiles(runDir)
		_ = os.Remove(filepath.Join(runDir, "launcher.drain"))
		_ = os.Remove(cfg.Paths.PIDFile)
		_ = os.Remove(stopFile)
	}()

	shutdownCtx, cancelShutdown := context.WithCancel(ctx)
	defer cancelShutdown()

	// Poll run\launcher.stop every 200ms for graceful stop requests.
	go func() {
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-shutdownCtx.Done():
				return
			case <-ticker.C:
				if _, err := os.Lstat(stopFile); err == nil {
					cancelShutdown()
					return
				}
			}
		}
	}()

	supEnv := buildWindowsSupervisorEnv(cfg)
	mgrEnv := buildWindowsManagerEnv(cfg)
	ingEnv := buildWindowsIngressEnv(cfg)

	supSvc := &windowsManagedService{
		spec: windowsChildSpec{
			Name:       "supervisor",
			Prefix:     "[supervisor] ",
			Executable: cfg.Bins.Supervisor,
			Dir:        cfg.GatewayDir,
			Env:        supEnv,
			PIDFile:    filepath.Join(runDir, "runtime-supervisor.pid"),
		},
		doneCh: make(chan struct{}),
	}
	mgrSvc := &windowsManagedService{
		spec: windowsChildSpec{
			Name:       "manager",
			Prefix:     "[manager] ",
			Executable: cfg.Bins.Manager,
			Dir:        cfg.Paths.DataDir,
			Env:        mgrEnv,
			PIDFile:    filepath.Join(runDir, "manager.pid"),
		},
		doneCh: make(chan struct{}),
	}
	ingSvc := &windowsManagedService{
		spec: windowsChildSpec{
			Name:       "ingress",
			Prefix:     "[ingress] ",
			Executable: cfg.Bins.Ingress,
			Dir:        cfg.Paths.HomeDir,
			Env:        ingEnv,
			PIDFile:    filepath.Join(runDir, "ingress.pid"),
		},
		doneCh: make(chan struct{}),
	}

	fatalCh := make(chan error, 1)
	onFatal := func(err error) {
		select {
		case fatalCh <- err:
		default:
		}
		cancelShutdown()
	}

	var logMu sync.Mutex
	writeLog := func(w io.Writer, prefix, line string) {
		logMu.Lock()
		_, _ = fmt.Fprintln(w, prefix+line)
		logMu.Unlock()
	}

	// 1. Start runtime-supervisor and wait for loopback HTTP readiness.
	go superviseWindowsService(shutdownCtx, supSvc, job, cfg.Timings, true, cfg.Stdout, cfg.Stderr, writeLog, onFatal)
	supClient := newLoopbackNoProxyHTTPClient(max(cfg.Timings.ReadinessPollInterval*2, 500*time.Millisecond))
	if err := waitWindowsReadiness(shutdownCtx, "runtime-supervisor", cfg.Timings.ReadinessPollInterval, func(checkCtx context.Context) bool {
		return supSvc.currentPID() > 0 && probeRuntimeSupervisorHTTPReady(checkCtx, supClient, cfg.Paths.RuntimeAddr, cfg.RuntimeToken)
	}); err != nil {
		supSvc.stop(cfg.Timings.SupervisorShutdownTimeout)
		select {
		case fErr := <-fatalCh:
			return fErr
		default:
			return err
		}
	}

	// 2. Start manager and wait for HTTP health/bootstrap readiness.
	go superviseWindowsService(shutdownCtx, mgrSvc, job, cfg.Timings, false, cfg.Stdout, cfg.Stderr, writeLog, onFatal)
	mgrClient := readinessHTTPClient(cfg.Timings.ReadinessPollInterval)
	mgrHealthURL := "http://" + cfg.Paths.ManagerAddr + "/health"
	mgrBootURL := managerBootstrapURL(mgrHealthURL)
	if err := waitWindowsReadiness(shutdownCtx, "manager", cfg.Timings.ReadinessPollInterval, func(checkCtx context.Context) bool {
		return mgrSvc.currentPID() > 0 && httpEndpointStatusOK(checkCtx, mgrClient, mgrHealthURL, mgrBootURL)
	}); err != nil {
		mgrSvc.stop(cfg.Timings.ManagerShutdownTimeout)
		supSvc.stop(cfg.Timings.SupervisorShutdownTimeout)
		select {
		case fErr := <-fatalCh:
			return fErr
		default:
			return err
		}
	}

	// 3. Start ingress and wait for public + admin TCP readiness.
	go superviseWindowsService(shutdownCtx, ingSvc, job, cfg.Timings, false, cfg.Stdout, cfg.Stderr, writeLog, onFatal)
	pubProbe := NormalizeTCPProbeAddr(cfg.Paths.IngressPublicAddr)
	if err := waitWindowsReadiness(shutdownCtx, "ingress", cfg.Timings.ReadinessPollInterval, func(checkCtx context.Context) bool {
		return ingSvc.currentPID() > 0 &&
			tcpProbeReady(checkCtx, pubProbe, cfg.Timings.ReadinessPollInterval) &&
			tcpProbeReady(checkCtx, cfg.Paths.IngressControlAddr, cfg.Timings.ReadinessPollInterval)
	}); err != nil {
		ingSvc.stop(cfg.Timings.DrainTimeout + cfg.Timings.IngressDrainGraceExtra)
		mgrSvc.stop(cfg.Timings.ManagerShutdownTimeout)
		supSvc.stop(cfg.Timings.SupervisorShutdownTimeout)
		select {
		case fErr := <-fatalCh:
			return fErr
		default:
			return err
		}
	}

	readyBody := fmt.Sprintf(
		"pid=%d\nruntime_supervisor_pid=%d\nmanager_pid=%d\ningress_pid=%d\n",
		os.Getpid(),
		supSvc.currentPID(),
		mgrSvc.currentPID(),
		ingSvc.currentPID(),
	)
	_ = writeAtomicPrivateFile(filepath.Join(runDir, "launcher.ready"), []byte(readyBody), 0o600)

	<-shutdownCtx.Done()

	// Graceful ordered drain: ingress -> manager -> runtime-supervisor.
	ingSvc.stop(cfg.Timings.DrainTimeout + cfg.Timings.IngressDrainGraceExtra)
	mgrSvc.stop(cfg.Timings.ManagerShutdownTimeout)
	supSvc.stop(cfg.Timings.SupervisorShutdownTimeout)

	select {
	case fErr := <-fatalCh:
		return fErr
	default:
		return nil
	}
}

func superviseWindowsService(
	shutdownCtx context.Context,
	svc *windowsManagedService,
	job *windowsJobObject,
	timings TimingConfig,
	isSupervisor bool,
	stdout, stderr io.Writer,
	writeLog func(io.Writer, string, string),
	onFatal func(error),
) {
	defer close(svc.doneCh)

	backoff := timings.InitialBackoff
	consecutiveShort := 0

	for {
		if shutdownCtx.Err() != nil {
			return
		}
		cmd := exec.Command(svc.spec.Executable)
		cmd.Dir = svc.spec.Dir
		cmd.Env = svc.spec.Env

		outPipe, err := cmd.StdoutPipe()
		if err != nil {
			onFatal(fmt.Errorf("%s stdout pipe: %w", svc.spec.Name, err))
			return
		}
		errPipe, err := cmd.StderrPipe()
		if err != nil {
			onFatal(fmt.Errorf("%s stderr pipe: %w", svc.spec.Name, err))
			return
		}

		startTime := time.Now()
		if err := cmd.Start(); err != nil {
			writeLog(stderr, "[launcher] ", fmt.Sprintf("failed starting %s: %v", svc.spec.Name, err))
			if isSupervisor {
				consecutiveShort++
				if consecutiveShort >= timings.SupervisorMaxConsecutiveShortFailures {
					onFatal(fmt.Errorf("runtime-supervisor failed %d consecutive times", consecutiveShort))
					return
				}
			}
			waitDur, next := nextRestartBackoff(backoff, 0, timings)
			backoff = next
			select {
			case <-shutdownCtx.Done():
				return
			case <-time.After(waitDur):
				continue
			}
		}

		pid := cmd.Process.Pid
		if err := job.AssignPID(pid); err != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			onFatal(fmt.Errorf("assign %s pid %d to windows job object: %w", svc.spec.Name, pid, err))
			return
		}
		svc.mu.Lock()
		svc.cmd = cmd
		svc.pid = pid
		svc.mu.Unlock()
		_ = writeAtomicPrivateFile(svc.spec.PIDFile, []byte(strconv.Itoa(pid)+"\n"), 0o600)

		var ioWG sync.WaitGroup
		ioWG.Add(2)
		go func() {
			defer ioWG.Done()
			scanPrefixed(outPipe, stdout, svc.spec.Prefix, writeLog)
		}()
		go func() {
			defer ioWG.Done()
			scanPrefixed(errPipe, stderr, svc.spec.Prefix, writeLog)
		}()

		waitErr := cmd.Wait()
		ioWG.Wait()
		uptime := time.Since(startTime)

		svc.mu.Lock()
		svc.cmd = nil
		svc.pid = 0
		stopping := svc.stopping
		svc.mu.Unlock()

		if stopping || shutdownCtx.Err() != nil {
			return
		}

		writeLog(stderr, "[launcher] ", fmt.Sprintf("%s exited after %s: %v", svc.spec.Name, uptime.Round(time.Millisecond), waitErr))
		if isSupervisor {
			if uptime < timings.SupervisorShortRunWindow {
				consecutiveShort++
				if consecutiveShort >= timings.SupervisorMaxConsecutiveShortFailures {
					onFatal(fmt.Errorf("runtime-supervisor crashed %d consecutive times under %s", consecutiveShort, timings.SupervisorShortRunWindow))
					return
				}
			} else {
				consecutiveShort = 0
			}
		}

		waitDur, next := nextRestartBackoff(backoff, uptime, timings)
		backoff = next
		select {
		case <-shutdownCtx.Done():
			return
		case <-time.After(waitDur):
		}
	}
}

func scanPrefixed(r io.Reader, dst io.Writer, prefix string, writeLog func(io.Writer, string, string)) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		writeLog(dst, prefix, sc.Text())
	}
}

func waitWindowsReadiness(ctx context.Context, label string, interval time.Duration, check func(context.Context) bool) error {
	if interval <= 0 {
		interval = DefaultReadinessPollInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if check(ctx) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func removeWindowsRunStateFiles(runDir string) {
	for _, name := range []string{
		"launcher.ready",
		"runtime-supervisor.pid",
		"manager.pid",
		"ingress.pid",
	} {
		_ = os.Remove(filepath.Join(runDir, name))
	}
}

func buildWindowsSupervisorEnv(cfg windowsSupervisorConfig) []string {
	env := make(map[string]string, len(cfg.EnvMap)+10)
	for k, v := range cfg.EnvMap {
		if k != "" {
			env[k] = v
		}
	}
	env["CPAMP_RUNTIME_ADDR"] = cfg.Paths.RuntimeAddr
	env["CPAMP_RUNTIME_IDENTITY"] = firstNonEmptyString(strings.TrimSpace(cfg.EnvMap["CPAMP_RUNTIME_IDENTITY"]), DefaultRuntimeIdentity)
	env["CPAMP_RUNTIME_TOKEN"] = cfg.RuntimeToken
	env["CPAMP_RUNTIME_JOURNAL_PATH"] = cfg.Paths.JournalPath
	env["CPAMP_CPA_EXECUTABLE"] = cfg.Bins.CPA
	env["CPAMP_CPA_ARTIFACT_MANIFEST"] = cfg.Bins.CPAManifest
	env["CPAMP_RUNTIME_CPA_ADDR"] = cfg.Paths.RuntimeCPAAddr
	env["CPAMP_RUNTIME_CPA_LISTEN_LOOPBACK"] = "1"
	delete(env, "CPAMP_RUNTIME_CPA_UID")
	delete(env, "CPAMP_RUNTIME_CPA_GID")
	stripLauncherOnlyEnvVars(env)
	return formatEnvMap(env)
}

func buildWindowsManagerEnv(cfg windowsSupervisorConfig) []string {
	env := make(map[string]string, len(cfg.EnvMap)+12)
	for k, v := range cfg.EnvMap {
		if k != "" {
			env[k] = v
		}
	}
	env["CPAMP_DEPLOYMENT_VARIANT"] = "native"
	env["USAGE_DATA_DIR"] = cfg.Paths.DataDir
	env["HTTP_ADDR"] = cfg.Paths.ManagerAddr
	env["CPAMP_RUNTIME_URL"] = "http://" + cfg.Paths.RuntimeAddr
	env["CPAMP_RUNTIME_TOKEN_FILE"] = cfg.Paths.TokenFile
	env["CPAMP_INGRESS_CONTROL_URL"] = "http://" + cfg.Paths.IngressControlAddr
	env["CPAMP_INGRESS_PUBLIC_URL"] = "http://" + NormalizeTCPProbeAddr(cfg.Paths.IngressPublicAddr)
	env["CPAMP_BASE_VERSION"] = Version
	env["CPAMP_BASE_INSTALL_ROOT"] = cfg.Paths.HomeDir
	env["CPAMP_RUNNING_SLOT"] = ""
	delete(env, "CPAMP_LAUNCHER_CONTROL_URL")
	delete(env, "CPAMP_LAUNCHER_TOKEN_FILE")
	delete(env, "CPAMP_RUNTIME_TOKEN")
	delete(env, "CPAMP_LAUNCHER_TOKEN")
	delete(env, "CPAMP_LAUNCHER_CONTROL_ADDR")
	delete(env, "CPAMP_TRIAL_HOLD")
	delete(env, "CPAMP_STORAGE_ID")
	delete(env, "CPAMP_ACTIVE_SLOT")
	return formatEnvMap(env)
}

func buildWindowsIngressEnv(cfg windowsSupervisorConfig) []string {
	env := make(map[string]string, len(cfg.EnvMap)+8)
	for k, v := range cfg.EnvMap {
		if k != "" {
			env[k] = v
		}
	}
	env["CPAMP_INGRESS_ADDR"] = cfg.Paths.IngressPublicAddr
	env["CPAMP_INGRESS_CONTROL_ADDR"] = cfg.Paths.IngressControlAddr
	env["CPAMP_MANAGER_URL"] = "http://" + cfg.Paths.ManagerAddr
	env["CPAMP_GATEWAY_URL"] = "http://" + cfg.Paths.RuntimeCPAAddr
	env["CPAMP_INGRESS_SHUTDOWN_TIMEOUT"] = cfg.Timings.DrainTimeout.String()
	delete(env, "CPAMP_RUNTIME_TOKEN")
	stripLauncherOnlyEnvVars(env)
	return formatEnvMap(env)
}

var _ = errors.Is
