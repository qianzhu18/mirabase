package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/web"
)

const webUsage = "Usage: mirabase web [--addr 127.0.0.1:4011] [--open]"

func cmdWeb(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("web", flag.ContinueOnError)
	setUsage(fs, webUsage)
	addr := fs.String("addr", "127.0.0.1:4011", "listen address for the local dashboard")
	openBrowser := fs.Bool("open", false, "open the dashboard URL in your default browser")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return usageError{err}
	}
	if fs.NArg() > 0 {
		return usageError{fmt.Errorf("unexpected argument %q", fs.Arg(0))}
	}

	client, err := api.NewOptionalFromEnv()
	if err != nil {
		return err
	}
	wd, _ := os.Getwd()
	srv, err := web.NewServer(web.Options{
		Client:  client,
		WorkDir: wd,
		Version: version,
	})
	if err != nil {
		return err
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	actualURL := "http://" + ln.Addr().String()
	fmt.Printf("Mirabase local dashboard listening at %s\n", actualURL)
	if !client.HasKey() {
		fmt.Println("Note: MIRABASE_API_KEY is not set in this shell; you can still manage host agents or paste a key in the UI.")
	}
	if *openBrowser {
		_ = openURLInBrowser(actualURL)
	}

	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		err := httpSrv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		errCh <- err
	}()

	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutCtx)
		return <-errCh
	case err := <-errCh:
		return err
	}
}

func openURLInBrowser(rawURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", rawURL).Start()
	case "windows":
		return exec.Command("cmd", "/c", "start", "", rawURL).Start()
	default:
		return exec.Command("xdg-open", rawURL).Start()
	}
}
