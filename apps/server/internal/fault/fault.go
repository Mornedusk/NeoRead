package fault

import (
	"context"
	"errors"
)

type Kind string

const (
	ErrorSave           Kind = "save"
	ErrorLocalParse     Kind = "local_parse"
	ErrorPermission     Kind = "permission"
	ErrorModel          Kind = "model"
	ErrorBilling        Kind = "billing"
	ErrorContext        Kind = "context_limit"
	ErrorContent        Kind = "content_policy"
	ErrorConfiguration  Kind = "configuration"
	ErrorAuthentication Kind = "authentication"
	ErrorCapability     Kind = "capability"
	ErrorBusy           Kind = "busy"
	ErrorProtocol       Kind = "protocol"
	ErrorUpstream       Kind = "upstream"
	ErrorLimit          Kind = "limit"
	ErrorNetwork        Kind = "network"
	ErrorTimeout        Kind = "timeout"
	ErrorCanceled       Kind = "canceled"
)

type Error struct {
	Kind    Kind
	Message string
}

func (e *Error) Error() string            { return e.Message }
func New(kind Kind, message string) error { return &Error{kind, message} }
func KindOf(err error) Kind {
	if errors.Is(err, context.Canceled) {
		return ErrorCanceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return ErrorTimeout
	}
	var e *Error
	if errors.As(err, &e) {
		return e.Kind
	}
	return ErrorUpstream
}
