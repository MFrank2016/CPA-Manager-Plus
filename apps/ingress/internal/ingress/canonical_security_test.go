package ingress

import (
	"context"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
)

func TestIngressCanonicalSecurityRejectsMultiEncodedAndMatrixSmuggling(t *testing.T) {
	var managerHits atomic.Int64
	var gatewayHits atomic.Int64

	manager := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		managerHits.Add(1)
		// Manager enforces canonical rejection on control/proxy paths.
		http.NotFound(w, r)
	}))
	t.Cleanup(manager.Close)

	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gatewayHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(gateway.Close)

	managerURL, _ := url.Parse(manager.URL)
	gatewayURL, _ := url.Parse(gateway.URL)

	fresh := &FreshRoutes{}
	handler := NewFreshHandler(fresh, managerURL, gatewayURL, log.New(io.Discard, "", 0), nil)
	handler.EnableFreshGatewayAdmission(func(context.Context) bool { return true })
	applyControlState(t, fresh, FreshRouteState{
		InstallationID:     "inst-sec-1",
		Generation:         "gen-sec-1",
		OperationID:        "op-sec-1",
		Revision:           1,
		Target:             "/cpamp-admin",
		InferenceTarget:    "/cpamp-api",
		SharedEntry:        false,
		Committed:          true,
		InferenceCommitted: true,
	}, http.StatusOK)

	deniedAtEdge := []struct {
		name   string
		method string
		target string
	}{
		{"triple_encoded_v8_management", http.MethodGet, "/v8%25252fmanagement/config/api-keys"},
		{"matrix_param_v8_management", http.MethodGet, "/v8;x=1/management/config/api-keys"},
		{"matrix_param_internal_fresh", http.MethodPost, "/internal;x=1/routing/fresh"},
		{"triple_encoded_internal_fresh", http.MethodPost, "/internal%25252frouting%25252ffresh"},
		{"matrix_param_retired_control", http.MethodGet, "/v0/management;x=1/auth-files"},
		{"triple_encoded_plugin_resource_escape", http.MethodGet, "/v0/resource/plugins/demo/%25252e%25252e/%25252e%25252e/v0/management/auth-files"},
		{"matrix_param_plugin_resource", http.MethodGet, "/v0;x=1/resource/plugins/demo/index.html"},
		{"plugin_resource_submodule_matrix", http.MethodGet, "/v0/resource/plugins/demo;x=1/index.html"},
		{"inference_triple_encoded_dot_escape", http.MethodGet, "/cpamp-api/v1/chat/%25252e%25252e/runtime"},
		{"inference_matrix_param_escape", http.MethodGet, "/cpamp-api/v1;x=1/models"},
		{"inference_control_byte", http.MethodGet, "/cpamp-api/v1/models%0afake"},
		// 10-layer nested encoding exceeds maxUnescapePasses and must fail closed.
		{"unconverged_10x_encoding", http.MethodGet, "/v1/models/%2525252525252525252e"},
		{"v8_management_encoded_query_delimiter", http.MethodGet, "/v8/management%3Ffoo=1"},
		{"v8_management_encoded_fragment_delimiter", http.MethodGet, "/v8/management%23frag"},
		{"internal_routing_fresh_encoded_query_delimiter", http.MethodGet, "/internal/routing/fresh%3Ffoo=1"},
		{"internal_drain_blocked_on_public_listener", http.MethodPost, "/internal/drain"},
		{"inference_runtime_encoded_query_delimiter", http.MethodGet, "/cpamp-api/v1/runtime%3Ffoo=1"},
		{"inference_runtime_encoded_fragment_delimiter", http.MethodGet, "/cpamp-api/v1/runtime%23frag"},
		{"inference_provider_v0_encoded_query_delimiter", http.MethodGet, "/cpamp-api/api/provider/v0%3Ffoo=1"},
		{"inference_provider_management_encoded_query_delimiter", http.MethodGet, "/cpamp-api/api/provider/management%3Ffoo=1"},
	}

	for _, tc := range deniedAtEdge {
		t.Run(tc.name, func(t *testing.T) {
			beforeMgr := managerHits.Load()
			beforeGw := gatewayHits.Load()
			req := httptest.NewRequest(tc.method, tc.target, nil)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusNotFound {
				t.Fatalf("%s %s status=%d, want 404", tc.method, tc.target, rec.Code)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("%s %s Cache-Control=%q, want no-store", tc.method, tc.target, cc)
			}
			if loc := rec.Header().Get("Location"); loc != "" {
				t.Fatalf("%s %s emitted Location=%q", tc.method, tc.target, loc)
			}
			if gatewayHits.Load() != beforeGw {
				t.Fatalf("%s %s reached model gateway!", tc.method, tc.target)
			}
			if managerHits.Load() != beforeMgr {
				t.Fatalf("%s %s reached manager instead of failing closed at Ingress edge!", tc.method, tc.target)
			}
		})
	}

	// Positive compatibility: single-encoded OpenAI/HF model ID on inference data plane still forwards cleanly.
	req := httptest.NewRequest(http.MethodGet, "/cpamp-api/v1/models/org%2Fgpt-4o", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || gatewayHits.Load() != 1 {
		t.Fatalf("valid single-encoded inference model path failed: status=%d gatewayHits=%d", rec.Code, gatewayHits.Load())
	}

	// Raw wire fragment or RequestURI mismatch on inference prefix must fail closed with 404 no-store.
	fragReq := &http.Request{
		Method:     http.MethodGet,
		RequestURI: "/cpamp-api/v1/models#frag",
		URL:        &url.URL{Path: "/cpamp-api/v1/models#frag"},
		Header:     http.Header{},
	}
	fragRec := httptest.NewRecorder()
	handler.ServeHTTP(fragRec, fragReq)
	if fragRec.Code != http.StatusNotFound || fragRec.Header().Get("Cache-Control") != "no-store" || gatewayHits.Load() != 1 {
		t.Fatalf("fragment RequestURI mismatch status=%d cc=%q gatewayHits=%d, want 404 no-store 1",
			fragRec.Code, fragRec.Header().Get("Cache-Control"), gatewayHits.Load())
	}

	// RFC 7230 absolute-form positive parity for plugin resource classification and StripInferenceRequest.
	absPluginReq := &http.Request{
		Method:     http.MethodGet,
		RequestURI: "http://example.com/v0/resource/plugins/demo/index.html",
		URL:        &url.URL{Scheme: "http", Host: "example.com", Path: "/v0/resource/plugins/demo/index.html"},
		Header:     http.Header{},
	}
	if route := NewTransitionalClassifier().ClassifyRequest(absPluginReq); route != RouteManager {
		t.Fatalf("ClassifyRequest(RFC 7230 absolute-form plugin resource) = %v, want RouteManager", route)
	}
	absInfReq := &http.Request{
		Method:     http.MethodGet,
		RequestURI: "http://example.com/cpamp-api/v1/models",
		URL:        &url.URL{Scheme: "http", Host: "example.com", Path: "/cpamp-api/v1/models"},
		Header:     http.Header{},
	}
	if stripped, ok := StripInferenceRequest(absInfReq, "/cpamp-api"); !ok || stripped.URL.Path != "/v1/models" {
		t.Fatalf("StripInferenceRequest(RFC 7230 absolute-form) ok=%v stripped=%v", ok, stripped)
	}

	// SharedEntry mode must not route matrix-parameter inference paths (/app/v1;x=1/models) to Manager;
	// it must reject them locally with 404 no-store and 0 Manager/Gateway hits.
	sharedFresh := &FreshRoutes{}
	sharedHandler := NewFreshHandler(sharedFresh, managerURL, gatewayURL, log.New(io.Discard, "", 0), nil)
	sharedHandler.EnableFreshGatewayAdmission(func(context.Context) bool { return true })
	applyControlState(t, sharedFresh, FreshRouteState{
		InstallationID:     "inst-shared-sec",
		Generation:         "gen-shared-sec",
		OperationID:        "op-shared-sec",
		Revision:           2,
		Target:             "/app",
		InferenceTarget:    "/app",
		SharedEntry:        true,
		Committed:          true,
		InferenceCommitted: true,
	}, http.StatusOK)

	beforeSharedMgr := managerHits.Load()
	beforeSharedGw := gatewayHits.Load()
	sharedMatrixReq := httptest.NewRequest(http.MethodGet, "/app/v1;x=1/models", nil)
	sharedMatrixRec := httptest.NewRecorder()
	sharedHandler.ServeHTTP(sharedMatrixRec, sharedMatrixReq)
	if sharedMatrixRec.Code != http.StatusNotFound || sharedMatrixRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("SharedEntry /app/v1;x=1/models status=%d cc=%q, want 404 no-store",
			sharedMatrixRec.Code, sharedMatrixRec.Header().Get("Cache-Control"))
	}
	if managerHits.Load() != beforeSharedMgr || gatewayHits.Load() != beforeSharedGw {
		t.Fatalf("SharedEntry /app/v1;x=1/models leaked upstream: mgr %d->%d gw %d->%d",
			beforeSharedMgr, managerHits.Load(), beforeSharedGw, gatewayHits.Load())
	}

	// Semicolon-containing committed controlBasePaths (including reserved-name-adjacent
	// "/models;blue", "/v0;blue/resource/plugins", and "/console;blue" after retiring
	// "/console") must classify as RouteManager in both Classify and ClassifyRequest
	// without matrix-stripping false-denies, while genuine and smuggled plugin-resource
	// probes remain strictly enforced.
	for _, semiPrefix := range []string{"/models;blue", "/v0;blue/resource/plugins"} {
		semiFresh := &FreshRoutes{}
		applyControlState(t, semiFresh, FreshRouteState{
			InstallationID: "inst-semi-" + semiPrefix,
			Generation:     "gen-semi-" + semiPrefix,
			OperationID:    "op-semi-" + semiPrefix,
			Revision:       1,
			Target:         semiPrefix,
			Committed:      true,
		}, http.StatusOK)
		semiClassifier := NewClassifier(semiFresh)
		for _, target := range []string{semiPrefix, semiPrefix + "/overview", semiPrefix + "/api/v2/operation"} {
			if got := semiClassifier.Classify(target); got != RouteManager {
				t.Fatalf("Classify(%s) with active %s = %v, want RouteManager", target, semiPrefix, got)
			}
			for _, method := range []string{http.MethodGet, http.MethodPost} {
				req := httptest.NewRequest(method, target, nil)
				if got := semiClassifier.ClassifyRequest(req); got != RouteManager {
					t.Fatalf("ClassifyRequest(%s %s) with active %s = %v, want RouteManager", method, target, semiPrefix, got)
				}
			}
		}
		if got := semiClassifier.Classify("/v0/resource/plugins/demo"); got != RouteDeny {
			t.Fatalf("Classify(/v0/resource/plugins/demo) with active %s = %v, want RouteDeny", semiPrefix, got)
		}
		if got := semiClassifier.ClassifyRequest(httptest.NewRequest(http.MethodGet, "/v0/resource/plugins/demo", nil)); got != RouteManager {
			t.Fatalf("ClassifyRequest(GET /v0/resource/plugins/demo) with active %s = %v, want RouteManager", semiPrefix, got)
		}
		if got := semiClassifier.ClassifyRequest(httptest.NewRequest(http.MethodPost, "/v0/resource/plugins/demo", nil)); got != RouteDeny {
			t.Fatalf("ClassifyRequest(POST /v0/resource/plugins/demo) with active %s = %v, want RouteDeny", semiPrefix, got)
		}
		if got := semiClassifier.ClassifyRequest(httptest.NewRequest(http.MethodGet, "/v0;other/resource/plugins/demo", nil)); got != RouteDeny {
			t.Fatalf("ClassifyRequest(GET /v0;other/resource/plugins/demo) with active %s = %v, want RouteDeny", semiPrefix, got)
		}
	}

	rotatedClassifier := NewOwnershipClassifier(
		ControlMatcherFunc(func(p string) bool {
			return p == "/console;blue" || len(p) > len("/console;blue") && p[:len("/console;blue")+1] == "/console;blue/"
		}),
		ControlMatcherFunc(func(p string) bool {
			return p == "/console" || len(p) > len("/console") && p[:len("/console")+1] == "/console/"
		}),
	)
	if got := rotatedClassifier.ClassifyRequest(httptest.NewRequest(http.MethodGet, "/console;blue/api/v2/operation", nil)); got != RouteManager {
		t.Fatalf("ClassifyRequest(/console;blue/api/v2/operation) after retiring /console = %v, want RouteManager", got)
	}
	if got := rotatedClassifier.ClassifyRequest(httptest.NewRequest(http.MethodGet, "/console/api/v2/operation", nil)); got != RouteDeny {
		t.Fatalf("ClassifyRequest(/console/api/v2/operation) on retired /console = %v, want RouteDeny", got)
	}
	if got := rotatedClassifier.ClassifyRequest(httptest.NewRequest(http.MethodGet, "/console;other/api/v2/operation", nil)); got != RouteDeny {
		t.Fatalf("ClassifyRequest(/console;other/api/v2/operation) against retired /console = %v, want RouteDeny", got)
	}
}
