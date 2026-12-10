# Code standards

Keep the event store and Unix socket inside a daemon-specific private directory by default. Keep bearer tokens out of source, logs, command output, and fixtures that resemble configured credentials. Use only synthetic payloads in tests.

Keep submission authorization separate from device access. An authenticated submitter can query its own delivery status. Event details and attachments travel through the authenticated Paseo plugin RPC. Sensitive notifications use a generic title and summary.

Persist event state before calling the notification API. Use the same push key for retries and preserve the original event for a repeated caller key. Paseo deduplicates push keys for 60 seconds. A daemon crash between acceptance and saving acceptance can cause a second delivery after that window.

Confirm conversation creation in the client. Pass the event as context using the configured provider and workspace. Reuse an existing conversation across devices.
