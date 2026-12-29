// Test backend with a barrier for simultaneous requests.
package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

func main() {
	var port, key, device, layers string
	var slots, size int
	for i, arg := range os.Args {
		switch arg {
		case "--list-devices":
			f, err := os.OpenFile("listings", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				panic(err)
			}
			f.WriteString("x")
			info, err := f.Stat()
			f.Close()
			if err != nil {
				panic(err)
			}
			fmt.Println("Available devices:")
			if info.Size() == 1 {
				switch os.Getenv("FIRST_LISTING") {
				case "invalid_output":
					fmt.Println("Vulkan0: bad")
					return
				case "cpu":
					return
				case "exit_error":
					os.Exit(17)
				case "block":
					for {
						if _, err := os.Stat("resume"); err == nil {
							break
						}
						time.Sleep(5 * time.Millisecond)
					}
				}
			}
			fmt.Println(" Vulkan0: AMD Radeon(TM) 610M (16280 MiB, 15466 MiB free)\n Vulkan1: NVIDIA RTX (7802 MiB, 7034 MiB free)")
			return
		case "--device":
			device = os.Args[i+1]
		case "--n-gpu-layers":
			layers = os.Args[i+1]
		case "--port":
			port = os.Args[i+1]
		case "--api-key":
			key = os.Args[i+1]
		case "--parallel":
			slots, _ = strconv.Atoi(os.Args[i+1])
		case "--ctx-size":
			size, _ = strconv.Atoi(os.Args[i+1])
		}
	}
	if size != max(8192, slots*4096) {
		panic("wrong context")
	}
	f, err := os.OpenFile("starts", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		panic(err)
	}
	fmt.Fprintln(f, slots)
	f.Close()
	if err := os.WriteFile(fmt.Sprintf("device-%d", slots), []byte(device+" "+layers), 0600); err != nil {
		panic(err)
	}
	if os.Getenv("FAIL_MULTI") != "" && slots > 1 || os.Getenv("FAIL_GPU") != "" && device != "none" {
		os.Exit(1)
	}
	var active atomic.Int32
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/health" {
			if _, err := os.Stat("check"); err == nil {
				f, err := os.OpenFile("probes", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
				if err != nil {
					panic(err)
				}
				f.WriteString("x")
				f.Close()
				for {
					if _, err := os.Stat("hold"); err != nil {
						break
					}
					select {
					case <-r.Context().Done():
						return
					case <-time.After(5 * time.Millisecond):
					}
				}
				if _, err := os.Stat("dead"); err == nil {
					w.WriteHeader(503)
				}
			}
			return
		}
		data, _ := io.ReadAll(r.Body)
		body := string(data)
		n := active.Add(1)
		defer active.Add(-1)
		if n > int32(slots) {
			w.WriteHeader(429)
			return
		}
		if n == int32(slots) {
			os.WriteFile("full", nil, 0600)
		}
		for os.Getenv("BARRIER") != "" {
			if _, err := os.Stat("resume"); err == nil {
				break
			}
			select {
			case <-r.Context().Done():
				return
			case <-time.After(5 * time.Millisecond):
			}
		}
		switch {
		case strings.Contains(body, "base64,aGFuZw=="): // hang
			<-r.Context().Done()
			return
		case strings.Contains(body, "base64,ZmFpbA=="): // fail
			w.WriteHeader(500)
			return
		case strings.Contains(body, "base64,bG9vcA=="): // loop
			fmt.Fprintf(w, "data: %s\n\n", `{"choices":[{"delta":{"content":"`+strings.Repeat("loop", 160)+`"}}]}`)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		out := "ok"
		if strings.Contains(body, "Formula Recognition:") {
			out = "x=1"
		}
		if strings.Contains(body, `"max_tokens":64`) {
			out = "(7.1)"
		}
		fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"content\":%q},\"finish_reason\":\"stop\"}]}\n\n", out)
	})
	panic(http.ListenAndServe("127.0.0.1:"+port, nil))
}
