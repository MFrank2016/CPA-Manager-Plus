//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsPrivateDirAndACL(t *testing.T) {
	base := t.TempDir()
	privDir := filepath.Join(base, "private")
	if err := ensureWindowsPrivateDir(privDir); err != nil {
		t.Fatalf("ensureWindowsPrivateDir: %v", err)
	}

	sd, err := windows.GetNamedSecurityInfo(
		privDir,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo: %v", err)
	}
	ctrl, _, err := sd.Control()
	if err != nil {
		t.Fatalf("sd.Control: %v", err)
	}
	if ctrl&windows.SE_DACL_PROTECTED == 0 {
		t.Fatalf("expected protected DACL on %s, got control=0x%x", privDir, ctrl)
	}

	// Verify reparse point (junction) is rejected.
	target := filepath.Join(base, "target")
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatalf("mkdir target: %v", err)
	}
	junction := filepath.Join(base, "junction")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", junction, target).CombinedOutput(); err != nil {
		t.Skipf("mklink /J unavailable in test environment: %v (%s)", err, string(out))
	}
	if err := ensureWindowsPrivateDir(junction); err == nil {
		t.Fatalf("expected ensureWindowsPrivateDir to reject junction %s", junction)
	}
}

func TestWindowsExclusiveLockContention(t *testing.T) {
	lockPath := filepath.Join(t.TempDir(), "run", "launcher.lock")
	first, err := acquireWindowsExclusiveLock(lockPath)
	if err != nil {
		t.Fatalf("first acquireWindowsExclusiveLock: %v", err)
	}
	defer func() { _ = first.Close() }()

	if second, err := acquireWindowsExclusiveLock(lockPath); err == nil {
		_ = second.Close()
		t.Fatalf("expected second acquireWindowsExclusiveLock to fail while first holds lock")
	}

	if err := first.Close(); err != nil {
		t.Fatalf("close first lock: %v", err)
	}

	third, err := acquireWindowsExclusiveLock(lockPath)
	if err != nil {
		t.Fatalf("re-acquire after release: %v", err)
	}
	_ = third.Close()
}

func TestWindowsJobObjectSuspendedAssignAndCloseKillsChild(t *testing.T) {
	job, err := newWindowsKillOnCloseJob()
	if err != nil {
		t.Fatalf("newWindowsKillOnCloseJob: %v", err)
	}
	defer func() { _ = job.Close() }()

	cmd := exec.Command("cmd.exe", "/c", "ping -n 30 127.0.0.1 >nul")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NEW_PROCESS_GROUP,
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start suspended child: %v", err)
	}
	pid := cmd.Process.Pid
	if err := job.AssignPID(pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("AssignPID(%d): %v", pid, err)
	}
	if err := resumeWindowsProcessThreads(pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("resumeWindowsProcessThreads(%d): %v", pid, err)
	}

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	// Closing the job must terminate the assigned child cleanly.
	if err := job.Close(); err != nil {
		t.Fatalf("job.Close: %v", err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("child pid %d survived job.Close()", pid)
	}
}

func TestBuildWindowsEnvContracts(t *testing.T) {
	cfg := windowsSupervisorConfig{
		Paths: nativePathsAndAddrs{
			HomeDir:            `C:\cpamp`,
			DataDir:            `C:\cpamp\data`,
			TokenFile:          `C:\cpamp\run\runtime-token`,
			RuntimeAddr:        "127.0.0.1:18318",
			ManagerAddr:        "127.0.0.1:18319",
			IngressControlAddr: "127.0.0.1:18320",
			IngressPublicAddr:  "0.0.0.0:18317",
			RuntimeCPAAddr:     "127.0.0.1:8317",
		},
		RuntimeToken: "secret-runtime-token-value",
		EnvMap: map[string]string{
			"CPAMP_RUNTIME_TOKEN":  "secret-runtime-token-value",
			"CPAMP_LAUNCHER_TOKEN": "secret-launcher-token-value",
		},
		Timings: TimingConfig{
			DrainTimeout: 15 * time.Second,
		},
	}

	mgrEnv := envSliceToMapForTest(buildWindowsManagerEnv(cfg))
	if mgrEnv["CPAMP_DEPLOYMENT_VARIANT"] != "native" {
		t.Fatalf("expected CPAMP_DEPLOYMENT_VARIANT=native, got %q", mgrEnv["CPAMP_DEPLOYMENT_VARIANT"])
	}
	if mgrEnv["CPAMP_RUNTIME_TOKEN_FILE"] != cfg.Paths.TokenFile {
		t.Fatalf("expected CPAMP_RUNTIME_TOKEN_FILE=%q, got %q", cfg.Paths.TokenFile, mgrEnv["CPAMP_RUNTIME_TOKEN_FILE"])
	}
	if _, leaked := mgrEnv["CPAMP_RUNTIME_TOKEN"]; leaked {
		t.Fatalf("CPAMP_RUNTIME_TOKEN must not be exposed to manager")
	}
	if _, leaked := mgrEnv["CPAMP_LAUNCHER_TOKEN"]; leaked {
		t.Fatalf("CPAMP_LAUNCHER_TOKEN must not be exposed to manager")
	}

	ingEnv := envSliceToMapForTest(buildWindowsIngressEnv(cfg))
	if ingEnv["CPAMP_INGRESS_ADDR"] != cfg.Paths.IngressPublicAddr {
		t.Fatalf("expected CPAMP_INGRESS_ADDR=%q, got %q", cfg.Paths.IngressPublicAddr, ingEnv["CPAMP_INGRESS_ADDR"])
	}
	if ingEnv["CPAMP_INGRESS_SHUTDOWN_TIMEOUT"] != "15s" {
		t.Fatalf("expected CPAMP_INGRESS_SHUTDOWN_TIMEOUT=15s, got %q", ingEnv["CPAMP_INGRESS_SHUTDOWN_TIMEOUT"])
	}
	if _, leaked := ingEnv["CPAMP_RUNTIME_TOKEN"]; leaked {
		t.Fatalf("CPAMP_RUNTIME_TOKEN must not be exposed to ingress")
	}
}

func envSliceToMapForTest(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, entry := range env {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	return out
}
