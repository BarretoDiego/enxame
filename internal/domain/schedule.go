package domain

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ParseClockMinutes parses an "HH:MM" 24-hour clock string into minutes since midnight [0, 1439].
func ParseClockMinutes(hhmm string) (int, error) {
	parts := strings.Split(strings.TrimSpace(hhmm), ":")
	if len(parts) != 2 {
		return 0, fmt.Errorf("invalid HH:MM time %q", hhmm)
	}
	h, err1 := strconv.Atoi(parts[0])
	m, err2 := strconv.Atoi(parts[1])
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, fmt.Errorf("invalid HH:MM time %q", hhmm)
	}
	return h*60 + m, nil
}

// IsInScheduleWindow reports whether now falls inside [startHHMM, endHHMM).
// Supports both daytime windows (e.g. 08:00-22:00) and overnight windows (e.g. 23:00-07:00).
func IsInScheduleWindow(now time.Time, startHHMM, endHHMM string) bool {
	start, err1 := ParseClockMinutes(startHHMM)
	end, err2 := ParseClockMinutes(endHHMM)
	if err1 != nil || err2 != nil {
		return false
	}
	cur := now.Hour()*60 + now.Minute()
	if start == end {
		return true
	}
	if start < end {
		return cur >= start && cur < end
	}
	// Overnight window: e.g. 22:00 -> 06:00
	return cur >= start || cur < end
}

// EffectiveBandwidthLimits computes the active download & upload limits (bytes/sec, 0 = unlimited)
// combining global settings, time-of-day schedule, and per-job overrides (strictest non-zero cap wins).
func EffectiveBandwidthLimits(settings BandwidthSettings, jobMaxDown, jobMaxUp int64, now time.Time) (downBps, upBps int64) {
	downBps = settings.GlobalMaxDownBps
	upBps = settings.GlobalMaxUpBps

	if settings.ScheduleEnabled && IsInScheduleWindow(now, settings.ScheduleStart, settings.ScheduleEnd) {
		downBps = settings.ScheduleDownBps
		upBps = settings.ScheduleUpBps
	}

	downBps = strictestCap(downBps, jobMaxDown)
	upBps = strictestCap(upBps, jobMaxUp)
	return downBps, upBps
}

func strictestCap(a, b int64) int64 {
	if a <= 0 {
		if b <= 0 {
			return 0
		}
		return b
	}
	if b <= 0 {
		return a
	}
	if b < a {
		return b
	}
	return a
}

// ComputeSeedRatio returns uploaded/downloaded (0 when downloaded <= 0).
func ComputeSeedRatio(downloaded, uploaded int64) float64 {
	if downloaded <= 0 || uploaded <= 0 {
		return 0
	}
	return float64(uploaded) / float64(downloaded)
}

// ShouldStopSeeding reports whether seeding should stop for a completed torrent.
// When maxRatio <= 0, seeding stops immediately upon download completion.
func ShouldStopSeeding(downloaded, uploaded int64, maxRatio float64) bool {
	if maxRatio <= 0 {
		return true
	}
	return ComputeSeedRatio(downloaded, uploaded) >= maxRatio
}
