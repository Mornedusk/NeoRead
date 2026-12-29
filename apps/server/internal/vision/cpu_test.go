package vision

import (
	"strings"
	"testing"
)

func TestCPUNameSnapshot(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"  Intel(R)  Core(TM)\ti7-12700K   CPU @ 3.60GHz \r\n", "Intel(R) Core(TM) i7-12700K CPU @ 3.60GHz"},
		{"AMD\u00a0Ryzen™ 9", "AMD Ryzen™ 9"},
		{" \t\n", ""},
		{"", ""},
	} {
		r := newRecognizer(nil, nil, tc.raw)
		t.Cleanup(r.Close)
		if got := r.Status().CPUName; got != tc.want {
			t.Errorf("CPUName for %q = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestParseCPUInfo(t *testing.T) {
	for _, tc := range []struct{ info, want string }{
		{"model\t: 165\nmodel name\t: Intel Core\nmodel name : second", "Intel Core"},
		{"Hardware : SoC\nModel : Board\nmodel name : ARM CPU", "ARM CPU"},
		{"Hardware : SoC\nModel : Board\nmodel name :  \n", "Board"},
		{"Model : \nHardware\t: ARM SoC\r\n", "ARM SoC"},
		{"model name\nmodel : 42\nprocessor : 0", ""},
		{"", ""},
	} {
		if got := parseCPUInfo(strings.NewReader(tc.info)); got != tc.want {
			t.Errorf("parseCPUInfo(%q) = %q, want %q", tc.info, got, tc.want)
		}
	}
}
