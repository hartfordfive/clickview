package rebalance

import (
	"math"
	"sort"
)

// Part is one active part of the table on one shard.
type Part struct {
	Name        string `json:"name"`
	PartitionID string `json:"partition_id"`
	Partition   string `json:"partition"`
	Rows        int64  `json:"rows"`
	Bytes       int64  `json:"bytes"`
}

// ShardLoad is what one shard holds of the table.
type ShardLoad struct {
	Shard  int    `json:"shard"`
	Weight int    `json:"weight"`
	Parts  []Part `json:"-"`
}

// Options tune the planner.
type Options struct {
	// TolerancePct: a shard within this many percent of its target is
	// balanced. Default 10.
	TolerancePct float64 `json:"tolerance_pct"`
	// MaxMoves caps the number of parts moved. Default 500.
	MaxMoves int `json:"max_moves"`
	// MaxPartBytes skips parts bigger than this (0: no limit).
	MaxPartBytes int64 `json:"max_part_bytes"`
}

func (o *Options) defaults() {
	if o.TolerancePct <= 0 {
		o.TolerancePct = 10
	}
	if o.MaxMoves <= 0 {
		o.MaxMoves = 500
	}
}

// Move relocates one part.
type Move struct {
	Part
	From int `json:"from"`
	To   int `json:"to"`
}

// ShardPlan is one shard before and after the plan.
type ShardPlan struct {
	Shard       int     `json:"shard"`
	Weight      int     `json:"weight"`
	Parts       int     `json:"parts"`
	Rows        int64   `json:"rows"`
	Bytes       int64   `json:"bytes"`
	Target      int64   `json:"target"`
	AfterParts  int     `json:"after_parts"`
	AfterRows   int64   `json:"after_rows"`
	AfterBytes  int64   `json:"after_bytes"`
	DeviationPc float64 `json:"deviation_pct"`
	AfterDevPc  float64 `json:"after_deviation_pct"`
}

// Proposal is what the planner suggests.
type Proposal struct {
	Shards     []ShardPlan `json:"shards"`
	Moves      []Move      `json:"moves"`
	MoveBytes  int64       `json:"move_bytes"`
	MoveRows   int64       `json:"move_rows"`
	SpreadPct  float64     `json:"spread_pct"`       // worst deviation from target, before
	AfterPct   float64     `json:"after_spread_pct"` // and after
	Balanced   bool        `json:"balanced"`         // already within tolerance
	Options    Options     `json:"options"`
	StopReason string      `json:"stop_reason,omitempty"`
}

// Plan proposes part moves that bring every shard close to its share of
// the data (by bytes on disk), weighted like the Distributed engine
// weighs shards. It is greedy: it keeps moving a part from the shard that
// is most over its target to the one most under it, picking the largest
// part that does not overshoot, until every shard is within tolerance.
// Moves are listed in that order; a part moves at most once.
func Plan(loads []ShardLoad, o Options) Proposal {
	o.defaults()
	p := Proposal{Options: o, Moves: []Move{}}
	if len(loads) == 0 {
		return p
	}
	var total int64
	var wsum int
	type sh struct {
		ShardPlan
		parts []Part // still movable, largest first
	}
	shards := make([]*sh, len(loads))
	for i, l := range loads {
		w := l.Weight
		if w <= 0 {
			w = 1
		}
		s := &sh{ShardPlan: ShardPlan{Shard: l.Shard, Weight: w}}
		for _, pt := range l.Parts {
			s.Parts++
			s.Rows += pt.Rows
			s.Bytes += pt.Bytes
			if o.MaxPartBytes <= 0 || pt.Bytes <= o.MaxPartBytes {
				s.parts = append(s.parts, pt)
			}
		}
		sort.Slice(s.parts, func(a, b int) bool {
			if s.parts[a].Bytes != s.parts[b].Bytes {
				return s.parts[a].Bytes > s.parts[b].Bytes
			}
			return s.parts[a].Name < s.parts[b].Name
		})
		s.AfterParts, s.AfterRows, s.AfterBytes = s.Parts, s.Rows, s.Bytes
		total += s.Bytes
		wsum += w
		shards[i] = s
	}
	for _, s := range shards {
		s.Target = int64(math.Round(float64(total) * float64(s.Weight) / float64(wsum)))
	}
	dev := func(bytes, target int64) float64 {
		if target == 0 {
			if bytes == 0 {
				return 0
			}
			return 100
		}
		return 100 * float64(bytes-target) / float64(target)
	}
	worst := func(after bool) float64 {
		w := 0.0
		for _, s := range shards {
			b := s.Bytes
			if after {
				b = s.AfterBytes
			}
			w = math.Max(w, math.Abs(dev(b, s.Target)))
		}
		return w
	}
	p.SpreadPct = worst(false)
	p.Balanced = total == 0 || p.SpreadPct <= o.TolerancePct

	for !p.Balanced {
		if worst(true) <= o.TolerancePct {
			break
		}
		if len(p.Moves) >= o.MaxMoves {
			p.StopReason = "reached the maximum number of moves"
			break
		}
		// Most over and most under target, in bytes.
		var over, under *sh
		for _, s := range shards {
			if over == nil || s.AfterBytes-s.Target > over.AfterBytes-over.Target {
				over = s
			}
			if under == nil || s.Target-s.AfterBytes > under.Target-under.AfterBytes {
				under = s
			}
		}
		excess, deficit := over.AfterBytes-over.Target, under.Target-under.AfterBytes
		room := min(excess, deficit)
		if room <= 0 {
			break
		}
		// Largest part that fits in room; else the smallest part, if moving
		// it still lowers the total distance from target (size < 2 × room).
		idx := -1
		for i, pt := range over.parts {
			if pt.Bytes <= room {
				idx = i
				break
			}
		}
		if idx < 0 && len(over.parts) > 0 && over.parts[len(over.parts)-1].Bytes < 2*room {
			idx = len(over.parts) - 1
		}
		if idx < 0 {
			p.StopReason = "the remaining parts are too big to move without overshooting; smaller parts (or more partitions) would balance further"
			break
		}
		pt := over.parts[idx]
		over.parts = append(over.parts[:idx], over.parts[idx+1:]...)
		over.AfterBytes -= pt.Bytes
		over.AfterRows -= pt.Rows
		over.AfterParts--
		under.AfterBytes += pt.Bytes
		under.AfterRows += pt.Rows
		under.AfterParts++
		p.Moves = append(p.Moves, Move{Part: pt, From: over.Shard, To: under.Shard})
		p.MoveBytes += pt.Bytes
		p.MoveRows += pt.Rows
	}
	p.AfterPct = worst(true)
	for _, s := range shards {
		s.DeviationPc = dev(s.Bytes, s.Target)
		s.AfterDevPc = dev(s.AfterBytes, s.Target)
		p.Shards = append(p.Shards, s.ShardPlan)
	}
	sort.Slice(p.Shards, func(i, j int) bool { return p.Shards[i].Shard < p.Shards[j].Shard })
	return p
}
