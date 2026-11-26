package domain_test

import (
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
)

func TestClampPriorityAndLabels(t *testing.T) {
	for _, tc := range []struct {
		in, want int
		label    string
	}{
		{-9, -1, "baixa"}, {-1, -1, "baixa"}, {0, 0, "normal"}, {1, 1, "alta"}, {42, 1, "alta"},
	} {
		if got := domain.ClampPriority(tc.in); got != tc.want {
			t.Fatalf("ClampPriority(%d) = %d, want %d", tc.in, got, tc.want)
		}
		if got := domain.PriorityLabel(tc.in); got != tc.label {
			t.Fatalf("PriorityLabel(%d) = %q, want %q", tc.in, got, tc.label)
		}
	}
}

func TestJobStateIsActive(t *testing.T) {
	active := map[domain.JobState]bool{
		domain.JobDispatching: true, domain.JobDownloading: true,
		domain.JobTransferring: true, domain.JobVerifying: true,
	}
	for _, st := range []domain.JobState{
		domain.JobQueued, domain.JobDispatching, domain.JobDownloading, domain.JobSeeding,
		domain.JobTransferring, domain.JobVerifying, domain.JobCompleted, domain.JobPaused,
		domain.JobFailed, domain.JobCancelled,
	} {
		if st.IsActive() != active[st] {
			t.Fatalf("%s.IsActive() = %v, want %v", st, st.IsActive(), active[st])
		}
	}
	if got := len(domain.ActiveJobStates()); got != len(active) {
		t.Fatalf("ActiveJobStates has %d states, want %d", got, len(active))
	}
	if domain.DefaultSettings().MaxActiveJobs != 0 {
		t.Fatalf("default MaxActiveJobs must be 0 (sem limite)")
	}
}
