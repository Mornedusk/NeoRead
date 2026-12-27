package neoread

type documentAccess struct {
	*serviceContext
	tasks     documentTasks
	manifests manifestCache
}
