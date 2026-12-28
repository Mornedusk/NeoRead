// A single-slot backend that deliberately ignores socket cancellation.
package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
)

func main() {
	var port, key string
	for i, arg := range os.Args {
		switch arg {
		case "--port":
			port = os.Args[i+1]
		case "--api-key":
			key = os.Args[i+1]
		}
	}
	var slot sync.Mutex
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/health" {
			return
		}
		slot.Lock()
		defer slot.Unlock()
		data, _ := io.ReadAll(r.Body)
		if strings.Contains(string(data), "Formula Recognition:") {
			fmt.Fprintf(w, "data: %s\n\n", `{"choices":[{"delta":{"content":"x=1"},"finish_reason":"stop"}]}`)
			return
		}
		fmt.Fprintf(w, "data: %s\n\n", `{"choices":[{"delta":{"content":"`+strings.Repeat("loop", 160)+`"}}]}`)
		w.(http.Flusher).Flush()
		select {}
	})
	if err := http.ListenAndServe("127.0.0.1:"+port, nil); err != nil {
		panic(err)
	}
}
