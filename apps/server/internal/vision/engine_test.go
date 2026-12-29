package vision

import (
	"context"
	"strings"
	"testing"
)

func TestDeviceProtocol(t *testing.T) {
	const line = "Vulkan0: NVIDIA RTX (7500 MiB, 6000 MiB free)"
	for _, bad := range []string{line + "\n" + line, line + " x", "Vulkan0:\nRTX (1 MiB, 1 MiB free)", "Vulkan0: bad",
		strings.Replace(line, "7500", "4294967296", 1), strings.Replace(line, "6000", "-1", 1), strings.Replace(line, "0:", "00:", 1)} {
		if _, ok := parseDevices(bad); ok {
			t.Error(bad)
		}
	}
	for _, unsafe := range []string{"C:\\private", "https://example.test", "Bearer private", "sk-private", "a\u202eb", strings.Repeat("X", 97), "bad\x00name"} {
		d, ok := parseDevices(strings.Replace(line, "NVIDIA RTX", unsafe, 1))
		if !ok || d[0].Name != "GPU 1" {
			t.Error(d)
		}
	}
	a, _ := parseDevices(line)
	for _, variant := range []struct {
		old, new string
		same     bool
	}{
		{"6000", "1", true}, {"NVIDIA RTX", "nvidia   rtx", true}, {"RTX", "GTX", false}, {"0:", "1:", false},
	} {
		b, ok := parseDevices(strings.Replace(line, variant.old, variant.new, 1))
		if !ok || (a[0].ID == b[0].ID) != variant.same {
			t.Error(variant)
		}
	}
	for _, bad := range []EnginePreference{{}, {Device: "Vulkan0"}, {Device: "gpu-123456789abcdefA"}, {Device: "auto", Slots: 13}, {Device: "cpu", Slots: -1}} {
		if bad.Validate() == nil {
			t.Error(bad)
		}
	}
}

func TestResolution(t *testing.T) {
	for _, tc := range []struct {
		total, free int64
		want        int
	}{{3999, 3499, 2}, {4000, 0, 4}, {3999, 3500, 4}, {7499, 5999, 4}, {7500, 0, 8}, {6999, 6000, 8}} {
		if n := (DeviceInfo{Dedicated: true, TotalMiB: tc.total, FreeMiB: tc.free}).autoSlots(); n != tc.want {
			t.Error(tc, n)
		}
	}
	ds, _ := parseDevices("log\r\nVulkan0: Shared (16000 MiB, 16000 MiB free)\nVulkan1: NVIDIA RTX (8000 MiB, 0 MiB free)\nVulkan2: NVIDIA RTX (8000 MiB, 0 MiB free)")
	for _, tc := range []struct {
		device        string
		slots         int
		env, selector string
		want          int
		source        string
		missing       bool
	}{
		{"auto", 0, "", "Vulkan1", 8, "auto", false}, {ds[0].ID, 0, "", "Vulkan0", 2, "auto", false}, {ds[2].ID, 1, "", "Vulkan2", 1, "manual", false},
		{"gpu-1234567890abcdef", 3, "", "Vulkan1", 3, "manual", true}, {"cpu", 12, "", "none", 12, "manual", false}, {"cpu", 3, "12", "none", 12, "environment", false},
	} {
		pref := EnginePreference{Device: tc.device, Slots: tc.slots}
		got := resolvePlan(ds, pref, tc.env)
		if pref.Validate() != nil || got.plan.device != tc.selector || got.plan.slots != tc.want || got.slotSource != tc.source || got.missing != tc.missing {
			t.Error(tc, got)
		}
	}
	for _, env := range []string{"04", "+4", "0", "13", " 4"} {
		got := resolvePlan(ds, EnginePreference{Device: "auto", Slots: 3}, env)
		if !got.invalidEnv || got.plan.slots != 3 || got.slotSource != "manual" {
			t.Error(env, got)
		}
	}
}

func TestExternalEngineHasNoControl(t *testing.T) {
	r := FromInference(nil)
	if r.Slots() != 1 || r.EnsureDetected(t.Context()) == nil || r.Reprobe(t.Context()) == nil {
		t.Fatal("external engine admitted control")
	}
}

// Done is first selected after the flight has been registered.
type waitingContext struct {
	context.Context
	joined chan struct{}
}

func (c waitingContext) Done() <-chan struct{} { c.joined <- struct{}{}; return c.Context.Done() }
