package server

import (
	"net/http"
	"net/http/pprof"
)

// PprofHandler serves Go's profiling endpoints under /debug/pprof/. main
// runs it on its own listener (server.pprof in the config), never on the
// UI's, so it is not reachable unless turned on.
func PprofHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	return mux
}
