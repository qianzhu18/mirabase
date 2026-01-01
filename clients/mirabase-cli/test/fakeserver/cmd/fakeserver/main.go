// Command fakeserver runs the fake server as a process, for acceptance tests in a container.
package main

import (
	"flag"
	"log"
	"net/http"

	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	key := flag.String("key", "", "accepted API key")
	minimal := flag.Bool("minimal-main", false, "nodes read through to main carry only the base DevTreeNode fields")
	flag.Parse()
	if *key == "" {
		log.Fatal("-key is required")
	}
	log.Fatal(http.ListenAndServe(*addr, fakeserver.New(fakeserver.Options{Key: *key, MinimalMain: *minimal})))
}
