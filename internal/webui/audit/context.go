package audit

import "context"

// actorIPKey is an unexported context key: its type (not value) is the key, so it
// cannot collide with any other package's context values.
type actorIPKey struct{}

// actorIPValue carries the request's audit attribution for one operation.
type actorIPValue struct {
	actor string
	ip    string
}

// WithActorIP returns a copy of ctx carrying the audit actor (the authenticated
// user) and the request's source IP for the operation. HTTP adapters resolve these
// from the request — the values themselves carry no net/http — so the
// transport-independent application layer can forward ctx to its audit sink without
// any HTTP dependency. Attribution is scoped to this context, so concurrent
// requests never share or exchange it.
func WithActorIP(ctx context.Context, actor, ip string) context.Context {
	return context.WithValue(ctx, actorIPKey{}, actorIPValue{actor: actor, ip: ip})
}

// ActorIP extracts the audit actor + source IP carried by ctx ("" when absent).
func ActorIP(ctx context.Context) (actor, ip string) {
	v, _ := ctx.Value(actorIPKey{}).(actorIPValue)
	return v.actor, v.ip
}
