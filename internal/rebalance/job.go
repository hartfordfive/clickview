package rebalance

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"clickview/internal/ch"
)

// Move states.
const (
	StatePending = "pending"
	StateRunning = "running"
	StateDone    = "done"
	StateSkipped = "skipped"
	StateFailed  = "failed"
)

// Job states.
const (
	JobRunning   = "running"
	JobDone      = "done"
	JobFailed    = "failed"
	JobCancelled = "cancelled"
)

// MoveStatus is one move as the job runs it.
type MoveStatus struct {
	Move
	State    string `json:"state"`
	Step     string `json:"step,omitempty"`
	Message  string `json:"message,omitempty"`
	Started  int64  `json:"started,omitempty"` // unix ms
	Finished int64  `json:"finished,omitempty"`
}

// Job carries out an approved TablePlan, one move after another.
type Job struct {
	mu         *sync.Mutex
	ID         string       `json:"id"`
	PlanID     string       `json:"plan_id"`
	Cluster    string       `json:"cluster"`
	Database   string       `json:"database"`
	Table      string       `json:"table"`
	State      string       `json:"state"`
	StartedBy  string       `json:"started_by"`
	Started    int64        `json:"started"`
	Finished   int64        `json:"finished,omitempty"`
	Moves      []MoveStatus `json:"moves"`
	Log        []string     `json:"log"`
	Error      string       `json:"error,omitempty"`
	DoneBytes  int64        `json:"done_bytes"`
	DoneRows   int64        `json:"done_rows"`
	TotalBytes int64        `json:"total_bytes"`
	Cancel     bool         `json:"cancel_requested"`
}

// Snapshot returns a copy safe to encode while the job runs.
func (j *Job) Snapshot() Job {
	j.mu.Lock()
	defer j.mu.Unlock()
	c := Job{mu: j.mu, ID: j.ID, PlanID: j.PlanID, Cluster: j.Cluster, Database: j.Database, Table: j.Table, State: j.State,
		StartedBy: j.StartedBy, Started: j.Started, Finished: j.Finished, Error: j.Error,
		DoneBytes: j.DoneBytes, DoneRows: j.DoneRows, TotalBytes: j.TotalBytes, Cancel: j.Cancel}
	c.Moves = append([]MoveStatus{}, j.Moves...)
	c.Log = append([]string{}, j.Log...)
	return c
}

func (j *Job) logf(format string, args ...any) {
	msg := time.Now().Format("15:04:05") + "  " + fmt.Sprintf(format, args...)
	j.mu.Lock()
	j.Log = append(j.Log, msg)
	if len(j.Log) > 2000 {
		j.Log = j.Log[len(j.Log)-2000:]
	}
	j.mu.Unlock()
}

func (j *Job) setMove(i int, f func(m *MoveStatus)) {
	j.mu.Lock()
	f(&j.Moves[i])
	j.mu.Unlock()
}

// RequestCancel stops the job after the move in progress.
func (j *Job) RequestCancel() {
	j.mu.Lock()
	j.Cancel = true
	j.mu.Unlock()
}

func (j *Job) cancelled() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.Cancel
}

// Running reports whether the job is still going.
func (j *Job) Running() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.State == JobRunning
}

// Audit is told about every statement that changes something.
type Audit func(action, target, outcome, msg string)

// Start begins carrying out plan in the background.
func Start(cl *Cluster, tp *TablePlan, user string, audit Audit) (*Job, error) {
	if !tp.Runnable() {
		if len(tp.Blockers) > 0 {
			return nil, fmt.Errorf("this plan cannot run: %s", strings.Join(tp.Blockers, "; "))
		}
		return nil, fmt.Errorf("this plan has nothing to move")
	}
	j := &Job{mu: &sync.Mutex{}, ID: tp.ID, PlanID: tp.ID, Cluster: cl.Name, Database: tp.Database, Table: tp.Table, State: JobRunning,
		StartedBy: user, Started: time.Now().UnixMilli(), Log: []string{}}
	for _, m := range tp.Proposal.Moves {
		j.Moves = append(j.Moves, MoveStatus{Move: m, State: StatePending})
		j.TotalBytes += m.Bytes
	}
	if audit == nil {
		audit = func(string, string, string, string) {}
	}
	go j.run(cl, tp, audit)
	return j, nil
}

func (j *Job) run(cl *Cluster, tp *TablePlan, audit Audit) {
	ctx := context.Background()
	t := ch.Ident(tp.Database) + "." + ch.Ident(tp.Table)
	target := tp.Database + "." + tp.Table
	exec := func(n *Node, stmt string) error {
		_, err := ch.Exec[map[string]any](ctx, n.client, Kind, stmt)
		return err
	}
	finish := func(state, errMsg string) {
		j.mu.Lock()
		j.State, j.Error, j.Finished = state, errMsg, time.Now().UnixMilli()
		j.mu.Unlock()
		audit("rebalance.finish", target, state, errMsg)
		slog.Info("rebalance: job finished", "cluster", cl.Name, "table", target, "state", state, "error", errMsg)
	}

	// Pause merges on every replica of the source shards, so that a part
	// is not merged away between being copied and being dropped.
	src := map[int]bool{}
	for _, m := range tp.Proposal.Moves {
		src[m.From] = true
	}
	var paused []*Node
	for _, s := range cl.Shards() {
		if !src[s] {
			continue
		}
		for _, n := range cl.Replicas(s) {
			if !n.OK() {
				j.logf("cannot pause merges on %s: %s", n.Name(), n.Error)
				continue
			}
			if err := exec(n, "SYSTEM STOP MERGES "+t); err != nil {
				j.logf("could not pause merges on %s: %v", n.Name(), err)
				continue
			}
			paused = append(paused, n)
			j.logf("paused merges of %s on %s", target, n.Name())
		}
	}
	defer func() {
		for _, n := range paused {
			if err := exec(n, "SYSTEM START MERGES "+t); err != nil {
				j.logf("COULD NOT RESTART MERGES on %s: %v. Run SYSTEM START MERGES %s there.", n.Name(), err, t)
				audit("rebalance.start_merges", target, "error", n.Name()+": "+err.Error())
				continue
			}
			j.logf("started merges of %s on %s again", target, n.Name())
		}
	}()

	for i := range j.Moves {
		if j.cancelled() {
			for k := i; k < len(j.Moves); k++ {
				j.setMove(k, func(m *MoveStatus) { m.State, m.Message = StateSkipped, "cancelled" })
			}
			j.logf("cancelled: %d moves not done", len(j.Moves)-i)
			finish(JobCancelled, "")
			return
		}
		mv := j.Moves[i].Move
		if err := j.moveOne(ctx, cl, tp, i, mv, exec, audit); err != nil {
			for k := i + 1; k < len(j.Moves); k++ {
				j.setMove(k, func(m *MoveStatus) { m.State, m.Message = StateSkipped, "stopped after an error" })
			}
			finish(JobFailed, err.Error())
			return
		}
	}
	finish(JobDone, "")
}

// moveOne copies one part to its new shard and drops it from the old one.
// A part that is gone (merged, dropped) is skipped. Any other error stops
// the job, with a message saying what state the part is in.
func (j *Job) moveOne(ctx context.Context, cl *Cluster, tp *TablePlan, i int, mv Move, exec func(*Node, string) error, audit Audit) error {
	target := tp.Database + "." + tp.Table
	label := fmt.Sprintf("part %s (shard %d → %d)", mv.Name, mv.From, mv.To)
	set := func(state, step, msg string) {
		j.setMove(i, func(m *MoveStatus) {
			m.State, m.Step, m.Message = state, step, msg
			if state == StateRunning && m.Started == 0 {
				m.Started = time.Now().UnixMilli()
			}
			if state != StateRunning && state != StatePending {
				m.Finished = time.Now().UnixMilli()
			}
		})
	}
	src, dst := cl.First(mv.From), cl.First(mv.To)
	if src == nil || dst == nil {
		set(StateFailed, "", "a node of the source or destination shard cannot be reached")
		return fmt.Errorf("%s: a node of shard %d or %d cannot be reached", label, mv.From, mv.To)
	}
	fetch, attach, drop := MoveSQL(tp.Database, tp.Table, mv.Name, tp.Paths[mv.From])
	where := "database = " + ch.Quote(tp.Database) + " AND table = " + ch.Quote(tp.Table) + " AND name = " + ch.Quote(mv.Name)

	set(StateRunning, "check", "")
	rows, err := ch.Select[struct {
		Rows int64 `json:"rows"`
	}](ctx, src.client, Kind, "SELECT rows FROM system.parts WHERE active AND "+where)
	if err != nil {
		set(StateFailed, "check", err.Error())
		return fmt.Errorf("%s: %w", label, err)
	}
	if len(rows) == 0 {
		set(StateSkipped, "check", "no longer an active part on the source shard (merged or dropped since the plan was made)")
		j.logf("%s: skipped, the part is no longer active on %s", label, src.Name())
		return nil
	}

	set(StateRunning, "fetch", "")
	j.logf("%s: fetching on %s", label, dst.Name())
	if err := exec(dst, fetch); err != nil {
		audit("rebalance.fetch", target, "error", label+": "+err.Error())
		set(StateFailed, "fetch", err.Error())
		return fmt.Errorf("%s: FETCH PART on %s failed (nothing changed; a partial copy may be left in its detached folder): %w", label, dst.Name(), err)
	}
	audit("rebalance.fetch", target, "ok", label)

	set(StateRunning, "attach", "")
	j.logf("%s: attaching on %s", label, dst.Name())
	if err := exec(dst, attach); err != nil {
		audit("rebalance.attach", target, "error", label+": "+err.Error())
		set(StateFailed, "attach", err.Error())
		return fmt.Errorf("%s: ATTACH PART on %s failed. The copy is in its detached folder (see Parts → Detached parts); the source still has the part, so no data is lost: %w", label, dst.Name(), err)
	}
	audit("rebalance.attach", target, "ok", label)

	set(StateRunning, "drop", "")
	j.logf("%s: dropping from %s", label, src.Name())
	if err := exec(src, drop); err != nil {
		audit("rebalance.drop", target, "error", label+": "+err.Error())
		set(StateFailed, "drop", err.Error())
		return fmt.Errorf("%s: the part was copied to shard %d but DROP PART on %s failed, so its rows are now on both shards. Run on %s: %s — %w", label, mv.To, src.Name(), src.Name(), drop, err)
	}
	audit("rebalance.drop", target, "ok", label)
	set(StateDone, "", "")
	j.mu.Lock()
	j.DoneBytes += mv.Bytes
	j.DoneRows += mv.Rows
	j.mu.Unlock()
	j.logf("%s: done (%d rows)", label, mv.Rows)
	return nil
}
