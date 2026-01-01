// Command quickstart writes a file, waits for it to be indexed, searches it and streams a cited answer.
//
//	export MIRABASE_API_KEY=mb_...
//	go run ./examples/quickstart
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	mirabase "github.com/mirabase/mirabase/sdk-go"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	mb, err := mirabase.NewClient(mirabase.WithUserAgent("quickstart/0"))
	if err != nil {
		log.Fatal(err)
	}

	// One Space per end user: created on first use, reused afterwards.
	user, err := mb.SpaceFor(ctx, "quickstart-user", &mirabase.EnsureSpaceParams{Name: "Quickstart"})
	if err != nil {
		log.Fatal(err)
	}

	write, err := user.Files.WriteString(ctx, "/notes/plan.md", "# Plan\n\nWe ship on Friday.\n", &mirabase.FileWriteParams{WaitSeconds: 10})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("wrote %s (version %s, request %s)\n", write.Entry.File.Path, write.VersionID, write.Meta.RequestID)

	hits, err := user.Search(ctx, "when do we ship?", nil)
	if err != nil {
		log.Fatal(err)
	}
	for _, hit := range hits.Data {
		fmt.Printf("%.2f %s: %s\n", hit.Score, hit.Path, hit.Text)
	}

	stream, err := user.AnswerStream(ctx, "When do we ship?", nil)
	var apiErr *mirabase.Error
	switch {
	case errors.Is(err, mirabase.ErrPaymentRequired) && errors.As(err, &apiErr):
		log.Fatalf("out of tokens (%s): %s", apiErr.Code, apiErr.Action)
	case err != nil:
		log.Fatal(err)
	}
	defer stream.Close()
	// The deltas are a draft (a replace event withdraws it), so a terminal shows progress and prints the final text once.
	for stream.Next() {
		if stream.Event().Type == mirabase.AnswerEventDelta {
			fmt.Fprint(os.Stderr, ".")
		}
	}
	if err := stream.Err(); err != nil {
		log.Fatal(err)
	}
	fmt.Fprintln(os.Stderr)
	fmt.Println(stream.Final().Answer)
	for _, c := range stream.Final().Citations {
		fmt.Printf("[%s] %s (version %s)\n", c.CitationID, c.Path, c.VersionID)
	}
	if u := stream.Final().Usage; u != nil {
		fmt.Fprintf(os.Stderr, "tokens charged: %d\n", u.TokensCharged)
	}
}
