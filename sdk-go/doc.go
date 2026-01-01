// Package mirabase is the Go client for the Mirabase Developer API (`/v2`), one API for files, knowledge and memory:
// versioned files, search, the context compiler, cited answers and memories that cite their source.
//
// Create a client once and share it; it is safe for concurrent use.
//
//	mb, err := mirabase.NewClient() // MIRABASE_API_KEY, MIRABASE_API_URL
//	if err != nil { ... }
//	if _, err := mb.Files.WriteString(ctx, "/notes/plan.md", "# Plan\n\nWe ship on Friday.\n", nil); err != nil { ... }
//	answer, err := mb.Answer(ctx, "When do we ship?", nil)
//
// Every method takes a [context.Context] first. Lists return a [Pager]; range over [Pager.All] to walk every page:
//
//	for entry, err := range mb.Entries.List(nil).All(ctx) {
//		if err != nil { ... }
//		fmt.Println(entry.Title)
//	}
//
// Failures from the API are [*Error] values. Use [errors.Is] with the sentinels ([ErrNotFound],
// [ErrPaymentRequired], [ErrRateLimited], ...) to branch on the class of failure, or [errors.As] to read the code:
//
//	var apiErr *mirabase.Error
//	if errors.As(err, &apiErr) && apiErr.Code == mirabase.CodeBalanceInsufficient { ... }
//
// Every result carries a [ResponseMeta] in its Meta field: the request id, the rate-limit bucket and, on accounts
// with prepaid tokens, the tokens the request was charged.
package mirabase
