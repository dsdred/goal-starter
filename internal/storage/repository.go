package storage

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/fsutil"
)

type LaunchInstanceEntry = domain.LaunchInstanceEntry
type RuntimeEntry = domain.RuntimeEntry
type ModelEntry = domain.ModelEntry
type PipelineEntry = domain.PipelineEntry
type PipelineModel = domain.PipelineModel
type CommandEntry = domain.CommandEntry
type InstructionEntry = domain.InstructionEntry

// InstanceStore is a minimal interface for instance operations needed by supervisor.
type InstanceStore interface {
	Create(e *LaunchInstanceEntry) error
	Get(id string) (*LaunchInstanceEntry, error)
	Update(e *LaunchInstanceEntry) error
	Delete(id string) error
	List() ([]*LaunchInstanceEntry, error)
	ListByModelID(modelID string) ([]*LaunchInstanceEntry, error)
}

// Repository is the unified data store for all entities.
type Repository interface {
	CreateInstance(e *LaunchInstanceEntry) error
	GetInstance(id string) (*LaunchInstanceEntry, error)
	UpdateInstance(e *LaunchInstanceEntry) error
	DeleteInstance(id string) error
	ListInstances() ([]*LaunchInstanceEntry, error)
	Create(e *LaunchInstanceEntry) error
	Get(id string) (*LaunchInstanceEntry, error)
	Update(e *LaunchInstanceEntry) error
	Delete(id string) error
	List() ([]*LaunchInstanceEntry, error)

	CreateRuntime(e *RuntimeEntry) error
	GetRuntime(id string) (*RuntimeEntry, error)
	UpdateRuntime(e *RuntimeEntry) error
	PatchRuntime(id string, p *RuntimePatch) error
	DeleteRuntime(id string) error
	ListRuntimes() ([]*RuntimeEntry, error)
	ReplaceRuntimeAndDelete(oldID, newID string) (int, error)
	CascadeDeleteRuntimeAndModels(id string) (int, error)
	DeleteTerminalInstances(mode string, ids []string, cutoff time.Time) (int, error)

	CreateModel(e *ModelEntry) error
	GetModel(id string) (*ModelEntry, error)
	UpdateModel(e *ModelEntry) error
	PatchModel(id string, p *ModelPatch) error
	DeleteModel(id string) error
	ListModels() ([]*ModelEntry, error)

	CreatePipeline(e *PipelineEntry) error
	GetPipeline(id string) (*PipelineEntry, error)
	UpdatePipeline(e *PipelineEntry) error
	DeletePipeline(id string) error
	ListPipelines() ([]*PipelineEntry, error)

	CreateCommand(e *CommandEntry) error
	GetCommand(id string) (*CommandEntry, error)
	UpdateCommand(e *CommandEntry) error
	DeleteCommand(id string) error
	ListCommands() ([]*CommandEntry, error)

	CreateInstruction(e *InstructionEntry) error
	GetInstruction(id string) (*InstructionEntry, error)
	UpdateInstruction(e *InstructionEntry) error
	DeleteInstruction(id string) error
	ListInstructions() ([]*InstructionEntry, error)

	CreateLaunchInstance(e *LaunchInstanceEntry) error
	GetLaunchInstance(id string) (*LaunchInstanceEntry, error)
	UpdateLaunchInstance(e *LaunchInstanceEntry) error
	DeleteLaunchInstance(id string) error
	ListLaunchInstances() ([]*LaunchInstanceEntry, error)
	ListByModelID(modelID string) ([]*LaunchInstanceEntry, error)

	SchemaVersion() int
	Upgrade() error
	SaveUnified(path string) error

	ValidateCrossReferences(ctx context.Context) error
	CountActiveInstances() int

	// ImportGraph classifies the given entities against current repository
	// state under the exclusive write lock and applies the plan it produces:
	// NEW entities are created and UPDATE entities are restored onto their own
	// identity, in one graph operation with one durable write. It returns the
	// authoritative plan, which reports created, updated and unchanged counts,
	// plus a *ErrImportConflict listing the blocking conflicts when the plan
	// cannot be applied safely — in that case nothing is written.
	ImportGraph(runtimes []*RuntimeEntry, models []*ModelEntry, pipelines []*PipelineEntry) (*ImportGraphPlan, error)
}

// ErrImportConflict is returned by ImportGraph when one or more imported
// entities can be applied neither safely nor unambiguously. An entity that
// already exists is never a conflict on its own: same ID with different
// restorable content is a restore, and same ID with equivalent content is
// unchanged (ADR 018 D3/D4).
type ErrImportConflict struct {
	Conflicts []ImportConflict
}

func (e *ErrImportConflict) Error() string {
	return fmt.Sprintf("import conflict: %d blocking conflict(s)", len(e.Conflicts))
}

// ImportConflict describes a single blocking collision.
type ImportConflict struct {
	Type   string
	ID     string
	Reason string
	Name   string
	// RelatedID is the colliding or unresolvable counterpart of ID.
	RelatedID string
}

// JSONRepository implements Repository using a single atomic JSON file.
type JSONRepository struct {
	mu             sync.RWMutex
	filePath       string
	runtimes       []*RuntimeEntry
	models         []*ModelEntry
	instances      []*LaunchInstanceEntry
	pipelines      []*PipelineEntry
	commands       []*CommandEntry
	instructions   []*InstructionEntry
	idGenerator    func() string
	writeFunc      func(path string, data []byte, perm os.FileMode) error
	importLockHook func()
}

func NewJSONRepository(filePath string) (Repository, error) {
	dir := filepath.Dir(filePath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, fmt.Errorf("create directory: %w", err)
	}

	r := &JSONRepository{
		filePath:    filePath,
		idGenerator: generateID,
		writeFunc:   fsutil.WriteFileDurable,
	}

	if err := r.load(); err != nil {
		if os.IsNotExist(err) {
			// A brand-new file never reaches the load() normalization (which only
			// runs once a file exists), so the freshly-minted commands and
			// instructions collections would otherwise stay nil and serialize as
			// null on the first save. Normalize just these collections so the
			// first save emits [] (ADR 028 D-4 / C-9; ADR 029 I-1). Other
			// collections keep their pre-existing behavior.
			if r.commands == nil {
				r.commands = make([]*CommandEntry, 0)
			}
			if r.instructions == nil {
				r.instructions = make([]*InstructionEntry, 0)
			}
			return r, r.save()
		}
		return nil, fmt.Errorf("load repository: %w", err)
	}

	return r, nil
}

// v5File represents the legacy v5 schema for migration.
type v5File struct {
	SchemaVersion int           `json:"schema_version"`
	Runtimes      []*v5Runtime  `json:"runtimes"`
	Models        []*v5Model    `json:"models"`
	Profiles      []*v5Profile  `json:"profiles"`
	Instances     []*v5Instance `json:"instances"`
}

type v5Runtime struct {
	ID               string            `json:"id"`
	Name             string            `json:"name"`
	Executable       string            `json:"executable"`
	WorkingDirectory string            `json:"working_directory,omitempty"`
	DefaultArgs      []string          `json:"default_args"`
	Environment      map[string]string `json:"environment,omitempty"`
	CreatedAt        time.Time         `json:"created_at"`
	UpdatedAt        time.Time         `json:"updated_at"`
}

type v5Model struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Path      string    `json:"path"`
	MMProj    string    `json:"mmproj,omitempty"`
	Format    string    `json:"format,omitempty"`
	Arguments []string  `json:"arguments,omitempty"`
	RuntimeID string    `json:"runtime_id,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

type v5Profile struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	RuntimeID      string            `json:"runtime_id"`
	ModelID        string            `json:"model_id,omitempty"`
	Host           string            `json:"host"`
	Port           int               `json:"port"`
	Args           []string          `json:"args,omitempty"`
	Environment    map[string]string `json:"environment,omitempty"`
	Active         bool              `json:"active"`
	AutostartDelay int               `json:"autostart_delay,omitempty"`
	CreatedAt      time.Time         `json:"created_at"`
	UpdatedAt      time.Time         `json:"updated_at"`
}

type v5Instance struct {
	ID               string            `json:"id"`
	ProfileID        string            `json:"profile_id"`
	RuntimeID        string            `json:"runtime_id"`
	ModelID          string            `json:"model_id,omitempty"`
	Executable       string            `json:"executable,omitempty"`
	Args             []string          `json:"args,omitempty"`
	WorkingDirectory string            `json:"working_directory,omitempty"`
	Environment      map[string]string `json:"environment,omitempty"`
	State            string            `json:"state"`
	PID              int               `json:"pid,omitempty"`
	ExitCode         int               `json:"exit_code,omitempty"`
	ExitClass        string            `json:"exit_class,omitempty"`
	LastError        string            `json:"last_error,omitempty"`
	StartedAt        time.Time         `json:"started_at,omitempty"`
	StoppedAt        time.Time         `json:"stopped_at,omitempty"`
	CreatedAt        time.Time         `json:"created_at"`
	UpdatedAt        time.Time         `json:"updated_at"`
}

func (r *JSONRepository) load() error {
	r.mu.Lock()
	defer r.mu.Unlock()

	data, err := os.ReadFile(r.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return err
		}
		data, err = r.tryBackup()
		if err != nil {
			return fmt.Errorf("load repository (main and backup failed): %w", err)
		}
	}

	// Detect schema version.
	var versionCheck struct {
		SchemaVersion int `json:"schema_version"`
	}
	if err := json.Unmarshal(data, &versionCheck); err != nil {
		log.Printf("WARN: main file corrupted, trying backup: file=%s error=%v", r.filePath, err)
		data, err = r.tryBackup()
		if err != nil {
			return fmt.Errorf("load repository (main and backup failed): %w", err)
		}
		if err := json.Unmarshal(data, &versionCheck); err != nil {
			return fmt.Errorf("backup file also corrupted: %w", err)
		}
	}

	if versionCheck.SchemaVersion <= 5 {
		if err := r.migrateV5(data); err != nil {
			return fmt.Errorf("migrate v5 to v7: %w", err)
		}
	} else if versionCheck.SchemaVersion == 6 {
		if err := r.migrateV6ToV7(data); err != nil {
			return fmt.Errorf("migrate v6 to v7: %w", err)
		}
	} else {
		// v7 through v10 share the same shape; each step is purely additive
		// (the pipelines key is absent in v7 files, the commands key is absent
		// in v7/v8 files, and the instructions key is absent in v7/v8/v9 files,
		// and each simply loads as an empty list; ADR 010 D1.2, ADR 028 D-4,
		// ADR 029 I-1). A v9 file is NOT rewritten by the load: the migration
		// to v10 materializes on the first mutation, exactly like the v9
		// commands migration.
		var unified struct {
			SchemaVersion int                    `json:"schema_version"`
			Runtimes      []*RuntimeEntry        `json:"runtimes"`
			Models        []*ModelEntry          `json:"models"`
			Instances     []*LaunchInstanceEntry `json:"instances"`
			Pipelines     []*PipelineEntry       `json:"pipelines"`
			Commands      []*CommandEntry        `json:"commands"`
			Instructions  []*InstructionEntry    `json:"instructions"`
		}
		if err := json.Unmarshal(data, &unified); err != nil {
			return fmt.Errorf("unmarshal unified schema: %w", err)
		}
		r.runtimes = unified.Runtimes
		r.models = unified.Models
		r.instances = unified.Instances
		r.pipelines = unified.Pipelines
		r.commands = unified.Commands
		r.instructions = unified.Instructions
	}

	if r.runtimes == nil {
		r.runtimes = make([]*RuntimeEntry, 0)
	}
	if r.models == nil {
		r.models = make([]*ModelEntry, 0)
	}
	if r.instances == nil {
		r.instances = make([]*LaunchInstanceEntry, 0)
	}
	if r.pipelines == nil {
		r.pipelines = make([]*PipelineEntry, 0)
	}
	// The v5/v6 migration paths (migrateV5 / migrateV6ToV7) and the unified
	// path on a v7/v8/v9 file leave r.commands / r.instructions nil (the keys
	// are simply absent); normalize to empty lists so every load path yields
	// valid, non-nil collections (ADR 028 D-4 / C-9; ADR 029 I-1).
	if r.commands == nil {
		r.commands = make([]*CommandEntry, 0)
	}
	if r.instructions == nil {
		r.instructions = make([]*InstructionEntry, 0)
	}
	r.backfillPipelineEntryIDs()

	return nil
}

// backfillPipelineEntryIDs assigns deterministic ids to legacy pipeline
// entries (files predating ADR 013 D1, entries without an id). The id
// follows the entry's position in the original list and is stable once
// persisted: a reload of a saved file never reassigns ids, and reordering
// entries after persistence never changes their ids (ADR 013 D6 stability).
func (r *JSONRepository) backfillPipelineEntryIDs() {
	for _, p := range r.pipelines {
		for i := range p.Models {
			if p.Models[i].ID == "" {
				p.Models[i].ID = p.ID + "-e" + strconv.Itoa(i+1)
			}
		}
	}
}

// migrateV5 converts a v5 repository file to v7 in memory.
func (r *JSONRepository) migrateV5(data []byte) error {
	var v5 v5File
	if err := json.Unmarshal(data, &v5); err != nil {
		return fmt.Errorf("unmarshal v5: %w", err)
	}

	// Build runtime DefaultArgs lookup.
	runtimeArgsMap := make(map[string][]string)
	for _, rt := range v5.Runtimes {
		runtimeArgsMap[rt.ID] = rt.DefaultArgs
	}

	// Migrate runtimes (no DefaultArgs in v7).
	r.runtimes = make([]*RuntimeEntry, 0, len(v5.Runtimes))
	for _, rt := range v5.Runtimes {
		r.runtimes = append(r.runtimes, &RuntimeEntry{
			ID:               rt.ID,
			Name:             rt.Name,
			Executable:       rt.Executable,
			WorkingDirectory: rt.WorkingDirectory,
			Environment:      rt.Environment,
			CreatedAt:        rt.CreatedAt,
			UpdatedAt:        rt.UpdatedAt,
		})
	}

	// Build old model lookup.
	modelMap := make(map[string]*v5Model)
	for _, m := range v5.Models {
		modelMap[m.ID] = m
	}

	// Migrate profiles → new models (folding DefaultArgs + Host/Port into args).
	r.models = make([]*ModelEntry, 0, len(v5.Profiles))
	for _, p := range v5.Profiles {
		args := make([]string, 0, len(runtimeArgsMap[p.RuntimeID])+len(p.Args)+8)
		args = append(args, runtimeArgsMap[p.RuntimeID]...)
		args = append(args, p.Args...)
		if p.ModelID != "" {
			if m, ok := modelMap[p.ModelID]; ok {
				if m.Path != "" {
					args = append(args, "-m", m.Path)
				}
				if m.MMProj != "" {
					args = append(args, "--mmproj", m.MMProj)
				}
				args = append(args, m.Arguments...)
			}
		}
		if p.Host != "" && !containsV5Flag(args, "--host", "-a") {
			args = append(args, "--host", p.Host)
		}
		if p.Port > 0 && !containsV5Flag(args, "--port") {
			args = append(args, "--port", fmt.Sprintf("%d", p.Port))
		}

		updatedAt := p.UpdatedAt
		if p.ModelID != "" {
			if m, ok := modelMap[p.ModelID]; ok && m.UpdatedAt.After(updatedAt) {
				updatedAt = m.UpdatedAt
			}
		}

		r.models = append(r.models, &ModelEntry{
			ID:             p.ID,
			Name:           p.Name,
			RuntimeID:      p.RuntimeID,
			Args:           args,
			Environment:    p.Environment,
			Active:         p.Active,
			AutostartDelay: p.AutostartDelay,
			CreatedAt:      p.CreatedAt,
			UpdatedAt:      updatedAt,
		})
	}

	// Migrate instances: profile_id → model_id.
	r.instances = make([]*LaunchInstanceEntry, 0, len(v5.Instances))
	for _, inst := range v5.Instances {
		r.instances = append(r.instances, &LaunchInstanceEntry{
			ID:               inst.ID,
			ModelID:          inst.ProfileID,
			RuntimeID:        inst.RuntimeID,
			Executable:       inst.Executable,
			Args:             inst.Args,
			WorkingDirectory: inst.WorkingDirectory,
			Environment:      inst.Environment,
			State:            inst.State,
			PID:              inst.PID,
			ExitCode:         inst.ExitCode,
			ExitClass:        inst.ExitClass,
			LastError:        inst.LastError,
			StartedAt:        inst.StartedAt,
			StoppedAt:        inst.StoppedAt,
			CreatedAt:        inst.CreatedAt,
			UpdatedAt:        inst.UpdatedAt,
		})
	}

	return nil
}

// v6Runtime is a temporary struct for reading v6 schema data.
type v6Runtime struct {
	ID               string            `json:"id"`
	Name             string            `json:"name"`
	Executable       string            `json:"executable"`
	WorkingDirectory string            `json:"working_directory,omitempty"`
	DefaultArgs      []string          `json:"default_args"`
	Environment      map[string]string `json:"environment,omitempty"`
	CreatedAt        time.Time         `json:"created_at"`
	UpdatedAt        time.Time         `json:"updated_at"`
}

// v6Model is a temporary struct for reading v6 schema data.
type v6Model struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	RuntimeID      string            `json:"runtime_id"`
	Args           []string          `json:"args,omitempty"`
	Host           string            `json:"host"`
	Port           int               `json:"port"`
	Environment    map[string]string `json:"environment,omitempty"`
	Active         bool              `json:"active"`
	AutostartDelay int               `json:"autostart_delay,omitempty"`
	CreatedAt      time.Time         `json:"created_at"`
	UpdatedAt      time.Time         `json:"updated_at"`
}

// v6File represents the v6 schema for migration to v7.
type v6File struct {
	SchemaVersion int                    `json:"schema_version"`
	Runtimes      []*v6Runtime           `json:"runtimes"`
	Models        []*v6Model             `json:"models"`
	Instances     []*LaunchInstanceEntry `json:"instances"`
}

// migrateV6ToV7 converts v6 data (with DefaultArgs, Host, Port) to v7 format.
func (r *JSONRepository) migrateV6ToV7(data []byte) error {
	var v6 v6File
	if err := json.Unmarshal(data, &v6); err != nil {
		return fmt.Errorf("unmarshal v6: %w", err)
	}

	runtimeArgsMap := make(map[string][]string, len(v6.Runtimes))
	r.runtimes = make([]*RuntimeEntry, 0, len(v6.Runtimes))
	for _, rt := range v6.Runtimes {
		runtimeArgsMap[rt.ID] = rt.DefaultArgs
		r.runtimes = append(r.runtimes, &RuntimeEntry{
			ID:               rt.ID,
			Name:             rt.Name,
			Executable:       rt.Executable,
			WorkingDirectory: rt.WorkingDirectory,
			Environment:      rt.Environment,
			CreatedAt:        rt.CreatedAt,
			UpdatedAt:        rt.UpdatedAt,
		})
	}

	r.models = make([]*ModelEntry, 0, len(v6.Models))
	for _, m := range v6.Models {
		args := make([]string, 0, len(runtimeArgsMap[m.RuntimeID])+len(m.Args)+4)
		args = append(args, runtimeArgsMap[m.RuntimeID]...)
		args = append(args, m.Args...)
		if m.Host != "" && !containsV5Flag(args, "--host", "-a") {
			args = append(args, "--host", m.Host)
		}
		if m.Port > 0 && !containsV5Flag(args, "--port") {
			args = append(args, "--port", fmt.Sprintf("%d", m.Port))
		}
		r.models = append(r.models, &ModelEntry{
			ID:             m.ID,
			Name:           m.Name,
			RuntimeID:      m.RuntimeID,
			Args:           args,
			Environment:    m.Environment,
			Active:         m.Active,
			AutostartDelay: m.AutostartDelay,
			CreatedAt:      m.CreatedAt,
			UpdatedAt:      m.UpdatedAt,
		})
	}

	r.instances = v6.Instances
	return nil
}

func containsV5Flag(args []string, flags ...string) bool {
	for _, arg := range args {
		for _, f := range flags {
			if arg == f {
				return true
			}
		}
	}
	return false
}

func hasFlag(args []string, flags ...string) bool {
	return containsV5Flag(args, flags...)
}

func (r *JSONRepository) tryBackup() ([]byte, error) {
	bakPath := r.filePath + ".bak"
	data, err := os.ReadFile(bakPath)
	if err != nil {
		return nil, fmt.Errorf("read backup: %w", err)
	}
	var check struct {
		SchemaVersion int
	}
	if err := json.Unmarshal(data, &check); err != nil {
		return nil, fmt.Errorf("validate backup: %w", err)
	}
	return data, nil
}

func (r *JSONRepository) saveLocked() error {
	return r.writeUnified(r.filePath)
}

func (r *JSONRepository) writeUnified(path string) error {
	data, err := json.MarshalIndent(map[string]interface{}{
		"schema_version": 10,
		"runtimes":       r.runtimes,
		"models":         r.models,
		"instances":      r.instances,
		"pipelines":      r.pipelines,
		"commands":       r.commands,
		"instructions":   r.instructions,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal JSON: %w", err)
	}
	wf := r.writeFunc
	if wf == nil {
		wf = fsutil.WriteFileDurable
	}
	return wf(path, data, 0o600)
}

func (r *JSONRepository) save() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.saveLocked()
}

func (r *JSONRepository) SchemaVersion() int { return 10 }

func (r *JSONRepository) Upgrade() error { return r.save() }

func (r *JSONRepository) SaveUnified(path string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.writeUnified(path)
}

// ─── Runtime CRUD ───

func (r *JSONRepository) CreateRuntime(e *RuntimeEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	now := time.Now()
	e.CreatedAt = now
	e.UpdatedAt = now
	for _, x := range r.runtimes {
		if x.ID == e.ID {
			return fmt.Errorf("runtime already exists: %s", e.ID)
		}
	}
	cp := *e
	previous := r.runtimes
	r.runtimes = append(r.runtimes, &cp)
	if err := r.saveLocked(); err != nil {
		r.runtimes = previous
		return err
	}
	return nil
}

func (r *JSONRepository) GetRuntime(id string) (*RuntimeEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.runtimes {
		if e.ID == id {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("runtime not found: %s", id)
}

func (r *JSONRepository) UpdateRuntime(e *RuntimeEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.runtimes {
		if x.ID == e.ID {
			e.UpdatedAt = time.Now()
			cp := *e
			previous := r.runtimes[i]
			r.runtimes[i] = &cp
			if err := r.saveLocked(); err != nil {
				r.runtimes[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("runtime not found: %s", e.ID)
}

// PatchRuntime applies a partial update to a runtime. Fields that are nil in
// the patch are preserved from the existing entry. Environment is patched
// per-key via the envPatch argument (nil = preserve existing env entirely).
type RuntimePatch struct {
	Name             *string
	Executable       *string
	WorkingDirectory *string
	Environment      []domain.EnvPatchOp
}

func (r *JSONRepository) PatchRuntime(id string, p *RuntimePatch) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.runtimes {
		if x.ID == id {
			updated := *x
			if p.Name != nil {
				updated.Name = *p.Name
			}
			if p.Executable != nil {
				updated.Executable = *p.Executable
			}
			if p.WorkingDirectory != nil {
				updated.WorkingDirectory = *p.WorkingDirectory
			}
			if p.Environment != nil {
				updated.Environment = domain.ApplyEnvPatch(x.Environment, p.Environment)
			}
			updated.UpdatedAt = time.Now()
			previous := r.runtimes[i]
			r.runtimes[i] = &updated
			if err := r.saveLocked(); err != nil {
				r.runtimes[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("runtime not found: %s", id)
}

func (r *JSONRepository) DeleteRuntime(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, e := range r.runtimes {
		if e.ID == id {
			previous := make([]*RuntimeEntry, len(r.runtimes))
			copy(previous, r.runtimes)
			r.runtimes = append(r.runtimes[:i], r.runtimes[i+1:]...)
			if err := r.saveLocked(); err != nil {
				r.runtimes = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("runtime not found: %s", id)
}

func (r *JSONRepository) ListRuntimes() ([]*RuntimeEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*RuntimeEntry, len(r.runtimes))
	for i, e := range r.runtimes {
		cp := *e
		out[i] = &cp
	}
	return out, nil
}

// ReplaceRuntimeAndDelete atomically rebinds models from oldID to newID, then deletes oldID.
func (r *JSONRepository) ReplaceRuntimeAndDelete(oldID, newID string) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	oldIdx := -1
	newFound := false
	for i, e := range r.runtimes {
		if e.ID == oldID {
			oldIdx = i
		}
		if e.ID == newID {
			newFound = true
		}
	}
	if oldIdx < 0 {
		return 0, fmt.Errorf("runtime not found: %s", oldID)
	}
	if !newFound {
		return 0, fmt.Errorf("runtime not found: %s", newID)
	}

	backupModels := r.models
	backupRuntimes := r.runtimes

	now := time.Now()
	models := make([]*ModelEntry, len(r.models))
	moved := 0
	for i, m := range r.models {
		cp := *m
		if cp.RuntimeID == oldID {
			cp.RuntimeID = newID
			cp.UpdatedAt = now
			moved++
		}
		models[i] = &cp
	}
	runtimes := make([]*RuntimeEntry, 0, len(r.runtimes)-1)
	for i, e := range r.runtimes {
		if i != oldIdx {
			runtimes = append(runtimes, e)
		}
	}

	r.models = models
	r.runtimes = runtimes
	if err := r.saveLocked(); err != nil {
		r.models = backupModels
		r.runtimes = backupRuntimes
		return 0, err
	}
	return moved, nil
}

// CascadeDeleteRuntimeAndModels atomically deletes a runtime and all models referencing it.
func (r *JSONRepository) CascadeDeleteRuntimeAndModels(id string) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	found := false
	for _, e := range r.runtimes {
		if e.ID == id {
			found = true
			break
		}
	}
	if !found {
		return 0, fmt.Errorf("runtime not found: %s", id)
	}

	backupModels := r.models
	backupRuntimes := r.runtimes

	models := make([]*ModelEntry, 0, len(r.models))
	deleted := 0
	for _, m := range r.models {
		if m.RuntimeID == id {
			deleted++
			continue
		}
		models = append(models, m)
	}
	runtimes := make([]*RuntimeEntry, 0, len(r.runtimes)-1)
	for _, e := range r.runtimes {
		if e.ID != id {
			runtimes = append(runtimes, e)
		}
	}

	r.models = models
	r.runtimes = runtimes
	if err := r.saveLocked(); err != nil {
		r.models = backupModels
		r.runtimes = backupRuntimes
		return 0, err
	}
	return deleted, nil
}

// DeleteTerminalInstances deletes instances matching the filter. Returns count deleted.
// Only terminal instances (exited, failed, stale) are ever deleted.
func (r *JSONRepository) DeleteTerminalInstances(mode string, ids []string, cutoff time.Time) (int, error) {
	switch mode {
	case "all_terminal", "older_than_7d", "older_than_30d", "selected":
	default:
		return 0, fmt.Errorf("invalid cleanup mode: %s", mode)
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	idSet := make(map[string]bool, len(ids))
	for _, id := range ids {
		idSet[id] = true
	}

	isTerminal := func(e *LaunchInstanceEntry) bool {
		switch e.State {
		case "exited", "failed", "stale":
			return true
		default:
			return false
		}
	}

	shouldDelete := func(e *LaunchInstanceEntry) bool {
		if !isTerminal(e) {
			return false
		}
		switch mode {
		case "all_terminal":
			return true
		case "older_than_7d", "older_than_30d":
			return !e.StoppedAt.IsZero() && e.StoppedAt.Before(cutoff)
		case "selected":
			return idSet[e.ID]
		}
		return false
	}

	deleted := 0
	kept := make([]*LaunchInstanceEntry, 0, len(r.instances))
	for _, e := range r.instances {
		if shouldDelete(e) {
			deleted++
			continue
		}
		kept = append(kept, e)
	}
	if deleted == 0 {
		return 0, nil
	}

	backup := r.instances
	r.instances = kept
	if err := r.saveLocked(); err != nil {
		r.instances = backup
		return 0, err
	}
	return deleted, nil
}

// ─── Model CRUD ───

func (r *JSONRepository) CreateModel(e *ModelEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	now := time.Now()
	e.CreatedAt = now
	e.UpdatedAt = now
	for _, x := range r.models {
		if x.ID == e.ID {
			return fmt.Errorf("model already exists: %s", e.ID)
		}
	}
	cp := *e
	previous := r.models
	r.models = append(r.models, &cp)
	if err := r.saveLocked(); err != nil {
		r.models = previous
		return err
	}
	return nil
}

func (r *JSONRepository) GetModel(id string) (*ModelEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.models {
		if e.ID == id {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("model not found: %s", id)
}

func (r *JSONRepository) UpdateModel(e *ModelEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.models {
		if x.ID == e.ID {
			e.UpdatedAt = time.Now()
			cp := *e
			previous := r.models[i]
			r.models[i] = &cp
			if err := r.saveLocked(); err != nil {
				r.models[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("model not found: %s", e.ID)
}

// PatchModel applies a partial update to a model. Fields that are nil in the
// patch are preserved from the existing entry. Environment is patched per-key
// via the envPatch argument (nil = preserve existing env entirely).
type ModelPatch struct {
	Name           *string
	RuntimeID      *string
	Args           *[]string
	Active         *bool
	AutostartDelay *int
	Environment    []domain.EnvPatchOp
}

func (r *JSONRepository) PatchModel(id string, p *ModelPatch) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.models {
		if x.ID == id {
			updated := *x
			if p.Name != nil {
				updated.Name = *p.Name
			}
			if p.RuntimeID != nil {
				updated.RuntimeID = *p.RuntimeID
			}
			if p.Args != nil {
				updated.Args = *p.Args
			}
			if p.Active != nil {
				updated.Active = *p.Active
			}
			if p.AutostartDelay != nil {
				updated.AutostartDelay = *p.AutostartDelay
			}
			if p.Environment != nil {
				updated.Environment = domain.ApplyEnvPatch(x.Environment, p.Environment)
			}
			updated.UpdatedAt = time.Now()
			previous := r.models[i]
			r.models[i] = &updated
			if err := r.saveLocked(); err != nil {
				r.models[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("model not found: %s", id)
}

func (r *JSONRepository) DeleteModel(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, e := range r.models {
		if e.ID == id {
			previous := make([]*ModelEntry, len(r.models))
			copy(previous, r.models)
			r.models = append(r.models[:i], r.models[i+1:]...)
			if err := r.saveLocked(); err != nil {
				r.models = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("model not found: %s", id)
}

func (r *JSONRepository) ListModels() ([]*ModelEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*ModelEntry, len(r.models))
	for i, e := range r.models {
		cp := *e
		out[i] = &cp
	}
	return out, nil
}

// ─── Pipeline CRUD ───

func (r *JSONRepository) CreatePipeline(e *PipelineEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	now := time.Now()
	e.CreatedAt = now
	e.UpdatedAt = now
	for _, x := range r.pipelines {
		if x.ID == e.ID {
			return fmt.Errorf("pipeline already exists: %s", e.ID)
		}
	}
	cp := *e
	if e.Models == nil {
		cp.Models = make([]PipelineModel, 0)
	}
	for i := range cp.Models {
		if cp.Models[i].ID == "" {
			cp.Models[i].ID = r.idGenerator()
		}
	}
	previous := r.pipelines
	r.pipelines = append(r.pipelines, &cp)
	if err := r.saveLocked(); err != nil {
		r.pipelines = previous
		return err
	}
	return nil
}

func (r *JSONRepository) GetPipeline(id string) (*PipelineEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.pipelines {
		if e.ID == id {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("pipeline not found: %s", id)
}

func (r *JSONRepository) UpdatePipeline(e *PipelineEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.pipelines {
		if x.ID == e.ID {
			e.UpdatedAt = time.Now()
			cp := *e
			if e.Models == nil {
				cp.Models = make([]PipelineModel, 0)
			}
			for j := range cp.Models {
				if cp.Models[j].ID == "" {
					cp.Models[j].ID = r.idGenerator()
				}
			}
			previous := r.pipelines[i]
			r.pipelines[i] = &cp
			if err := r.saveLocked(); err != nil {
				r.pipelines[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("pipeline not found: %s", e.ID)
}

func (r *JSONRepository) DeletePipeline(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, e := range r.pipelines {
		if e.ID == id {
			previous := make([]*PipelineEntry, len(r.pipelines))
			copy(previous, r.pipelines)
			r.pipelines = append(r.pipelines[:i], r.pipelines[i+1:]...)
			if err := r.saveLocked(); err != nil {
				r.pipelines = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("pipeline not found: %s", id)
}

func (r *JSONRepository) ListPipelines() ([]*PipelineEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*PipelineEntry, len(r.pipelines))
	for i, e := range r.pipelines {
		cp := *e
		out[i] = &cp
	}
	return out, nil
}

// ─── Command CRUD ───
//
// Saved-command definitions (ADR 028 D-3/D-4). These methods are pure
// persistence — the same contract as the Model/Pipeline CRUD above: value
// copies so no mutable internal pointer escapes, a single durable write per
// mutation with rollback of the in-memory state on write failure, and no
// target validation or cascade here. Closed-set and target-existence
// validation (D-6) and missing-target preservation (D-7) are the
// application-layer CommandService's job (ADR 028 I-2/I-4); deleting a
// model or pipeline in those methods therefore never touches the commands
// collection, and a command whose target_id no longer resolves persists
// unchanged across save/reload.

func (r *JSONRepository) CreateCommand(e *CommandEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	now := time.Now()
	e.CreatedAt = now
	e.UpdatedAt = now
	for _, x := range r.commands {
		if x.ID == e.ID {
			return fmt.Errorf("command already exists: %s", e.ID)
		}
	}
	cp := *e
	previous := r.commands
	r.commands = append(r.commands, &cp)
	if err := r.saveLocked(); err != nil {
		r.commands = previous
		return err
	}
	return nil
}

func (r *JSONRepository) GetCommand(id string) (*CommandEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.commands {
		if e.ID == id {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("command not found: %s", id)
}

func (r *JSONRepository) UpdateCommand(e *CommandEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.commands {
		if x.ID == e.ID {
			e.UpdatedAt = time.Now()
			cp := *e
			previous := r.commands[i]
			r.commands[i] = &cp
			if err := r.saveLocked(); err != nil {
				r.commands[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("command not found: %s", e.ID)
}

func (r *JSONRepository) DeleteCommand(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, e := range r.commands {
		if e.ID == id {
			previous := make([]*CommandEntry, len(r.commands))
			copy(previous, r.commands)
			r.commands = append(r.commands[:i], r.commands[i+1:]...)
			if err := r.saveLocked(); err != nil {
				r.commands = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("command not found: %s", id)
}

func (r *JSONRepository) ListCommands() ([]*CommandEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*CommandEntry, len(r.commands))
	for i, e := range r.commands {
		cp := *e
		out[i] = &cp
	}
	return out, nil
}

// ─── Instruction CRUD ───
//
// Instruction Definitions (ADR 029 D-3/D-5). The contract mirrors the command
// CRUD above — a single durable write per mutation with rollback of the
// in-memory state on write failure, and no semantic validation here (the
// structural validation contract and name uniqueness are the application-
// layer InstructionService's job, ADR 029 D-15/F) — with one difference:
// InstructionEntry carries slices, RawMessages and a layout map, so every
// crossing of the repository boundary uses the deep Clone() (a shallow
// `cp := *e` would let a caller mutate stored state through a shared backing
// array; ADR 029 I-1 aliasing requirement).

func (r *JSONRepository) CreateInstruction(e *InstructionEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	now := time.Now()
	e.CreatedAt = now
	e.UpdatedAt = now
	for _, x := range r.instructions {
		if x.ID == e.ID {
			return fmt.Errorf("instruction already exists: %s", e.ID)
		}
	}
	cp := e.Clone()
	previous := r.instructions
	r.instructions = append(r.instructions, cp)
	if err := r.saveLocked(); err != nil {
		r.instructions = previous
		return err
	}
	return nil
}

func (r *JSONRepository) GetInstruction(id string) (*InstructionEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.instructions {
		if e.ID == id {
			return e.Clone(), nil
		}
	}
	return nil, fmt.Errorf("instruction not found: %s", id)
}

func (r *JSONRepository) UpdateInstruction(e *InstructionEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.instructions {
		if x.ID == e.ID {
			e.UpdatedAt = time.Now()
			cp := e.Clone()
			previous := r.instructions[i]
			r.instructions[i] = cp
			if err := r.saveLocked(); err != nil {
				r.instructions[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("instruction not found: %s", e.ID)
}

func (r *JSONRepository) DeleteInstruction(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, e := range r.instructions {
		if e.ID == id {
			previous := make([]*InstructionEntry, len(r.instructions))
			copy(previous, r.instructions)
			r.instructions = append(r.instructions[:i], r.instructions[i+1:]...)
			if err := r.saveLocked(); err != nil {
				r.instructions = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("instruction not found: %s", id)
}

func (r *JSONRepository) ListInstructions() ([]*InstructionEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*InstructionEntry, len(r.instructions))
	for i, e := range r.instructions {
		out[i] = e.Clone()
	}
	return out, nil
}

// ImportGraph atomically plans and applies a graph import. Classification,
// mutation, and the durable write happen under a single exclusive lock, so the
// plan cannot go stale against concurrent CRUD. Policy is restore (ADR 018): a
// NEW entity is appended, an UPDATE entity replaces its own record in place with
// the restored projection, and an UNCHANGED entity is not written at all. When
// any entity is blocked, nothing is written and the returned error is a
// *ErrImportConflict carrying the plan.
//
// NEW and UPDATE are applied as one graph operation with exactly one durable
// write (D13): the resulting lists are composed first, so the repository is only
// mutated once every check has passed, and a save failure restores the previous
// record pointers and slices. The per-entity Update* methods are not used here —
// they take the same non-reentrant mutex and each performs its own write.
//
// Before that single write, the resulting graph is verified to hold no two
// different runtimes under one case-insensitive name. The planner owns
// classification; this is defense-in-depth only (D13), and a violation it catches
// surfaces as an import conflict listing the collided runtimes as BLOCKED with
// zero durable mutation and no in-memory residue (D-15).
func (r *JSONRepository) ImportGraph(runtimes []*RuntimeEntry, models []*ModelEntry, pipelines []*PipelineEntry) (*ImportGraphPlan, error) {
	r.mu.Lock()
	if r.importLockHook != nil {
		r.importLockHook()
	}
	defer r.mu.Unlock()

	plan := PlanGraphImport(ImportGraphState{
		Runtimes:  r.runtimes,
		Models:    r.models,
		Pipelines: r.pipelines,
	}, runtimes, models, pipelines)

	if plan.HasBlocked() {
		return plan, &ErrImportConflict{Conflicts: planConflicts(plan)}
	}

	if !plan.WillMutate() {
		// Nothing to create or update: the repository and its durable file stay
		// byte-identical (ADR 018 D4/D13).
		return plan, nil
	}

	now := time.Now()

	// Compose the resulting graph without touching repository state, so a rejected
	// apply cannot leave residue behind. Creates append; updates replace the record
	// at its own index, keeping the list order the repository already has.
	nextRuntimes := make([]*RuntimeEntry, len(r.runtimes), len(r.runtimes)+len(plan.CreateRuntimes))
	copy(nextRuntimes, r.runtimes)
	runtimeIndex := make(map[string]int, len(r.runtimes))
	for i, e := range r.runtimes {
		runtimeIndex[e.ID] = i
	}
	for _, e := range plan.UpdateRuntimes {
		i, ok := runtimeIndex[e.ID]
		if !ok {
			return nil, fmt.Errorf("import plan updates unknown runtime: %s", e.ID)
		}
		cp := *e
		cp.UpdatedAt = now
		nextRuntimes[i] = &cp
	}
	for _, e := range plan.CreateRuntimes {
		cp := *e
		cp.CreatedAt = now
		cp.UpdatedAt = now
		nextRuntimes = append(nextRuntimes, &cp)
	}

	nextModels := make([]*ModelEntry, len(r.models), len(r.models)+len(plan.CreateModels))
	copy(nextModels, r.models)
	modelIndex := make(map[string]int, len(r.models))
	for i, e := range r.models {
		modelIndex[e.ID] = i
	}
	for _, e := range plan.UpdateModels {
		i, ok := modelIndex[e.ID]
		if !ok {
			return nil, fmt.Errorf("import plan updates unknown model: %s", e.ID)
		}
		cp := *e
		cp.UpdatedAt = now
		nextModels[i] = &cp
	}
	for _, e := range plan.CreateModels {
		cp := *e
		cp.CreatedAt = now
		cp.UpdatedAt = now
		nextModels = append(nextModels, &cp)
	}

	nextPipelines := make([]*PipelineEntry, len(r.pipelines), len(r.pipelines)+len(plan.CreatePipelines))
	copy(nextPipelines, r.pipelines)
	pipelineIndex := make(map[string]int, len(r.pipelines))
	for i, e := range r.pipelines {
		pipelineIndex[e.ID] = i
	}
	for _, e := range plan.UpdatePipelines {
		i, ok := pipelineIndex[e.ID]
		if !ok {
			return nil, fmt.Errorf("import plan updates unknown pipeline: %s", e.ID)
		}
		cp := withAllocatedEntryIDs(e, r.idGenerator)
		cp.UpdatedAt = now
		nextPipelines[i] = cp
	}
	for _, e := range plan.CreatePipelines {
		cp := withAllocatedEntryIDs(e, r.idGenerator)
		cp.CreatedAt = now
		cp.UpdatedAt = now
		nextPipelines = append(nextPipelines, cp)
	}

	// Defense-in-depth: the planner is authoritative for classification, so
	// reaching this check with a collided graph means an escaped invariant. Fail
	// before the write, name the collided runtimes, and change nothing.
	if conflicts := runtimeNameConflicts(nextRuntimes); len(conflicts) > 0 {
		for _, c := range conflicts {
			plan.addEscapedBlock(c.Type, c.ID, c.Name, c.Reason, c.RelatedID)
		}
		return plan, &ErrImportConflict{Conflicts: conflicts}
	}

	// Capture rollback state (copy slice headers, not backing arrays).
	prevRuntimes := make([]*RuntimeEntry, len(r.runtimes))
	copy(prevRuntimes, r.runtimes)
	prevModels := make([]*ModelEntry, len(r.models))
	copy(prevModels, r.models)
	prevPipelines := make([]*PipelineEntry, len(r.pipelines))
	copy(prevPipelines, r.pipelines)

	r.runtimes = nextRuntimes
	r.models = nextModels
	r.pipelines = nextPipelines

	// Single durable write.
	if err := r.saveLocked(); err != nil {
		r.runtimes = prevRuntimes
		r.models = prevModels
		r.pipelines = prevPipelines
		return nil, err
	}
	return plan, nil
}

// planConflicts converts the plan's blocked classifications into the conflict
// list ImportGraph reports.
func planConflicts(plan *ImportGraphPlan) []ImportConflict {
	conflicts := make([]ImportConflict, 0, len(plan.Blocked))
	for _, c := range plan.Blocked {
		conflicts = append(conflicts, ImportConflict{
			Type:      c.Type,
			ID:        c.ID,
			Reason:    c.Reason,
			Name:      c.Name,
			RelatedID: c.RelatedID,
		})
	}
	return conflicts
}

// withAllocatedEntryIDs copies a pipeline record and fills every empty entry ID
// with a fresh repository ID, the same allocation CreatePipeline and
// UpdatePipeline perform (ADR 018 D10). The copy is not incidental: writing entry
// IDs into the caller's backing array would leave an aborted import holding a
// mutated record.
func withAllocatedEntryIDs(e *PipelineEntry, gen func() string) *PipelineEntry {
	cp := *e
	entries := make([]PipelineModel, len(e.Models))
	copy(entries, e.Models)
	cp.Models = entries
	for i := range cp.Models {
		if cp.Models[i].ID == "" {
			cp.Models[i].ID = gen()
		}
	}
	return &cp
}

// runtimeNameConflicts reports every runtime in the graph that shares one
// case-insensitive name with a different runtime ID. Each collided runtime of a
// name is reported, so the conflict body names both sides of the collision, and
// the counterpart is the lexicographically smallest other holder ID (ADR 018
// D-14). Output order is fixed by name then ID, never by graph order.
func runtimeNameConflicts(runtimes []*RuntimeEntry) []ImportConflict {
	groups := make(map[string][]*RuntimeEntry)
	for _, e := range runtimes {
		k := strings.ToLower(e.Name)
		groups[k] = append(groups[k], e)
	}
	keys := make([]string, 0, len(groups))
	for k, group := range groups {
		if len(group) < 2 {
			continue
		}
		distinct := make(map[string]bool, len(group))
		for _, e := range group {
			distinct[e.ID] = true
		}
		if len(distinct) < 2 {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var out []ImportConflict
	for _, k := range keys {
		distinct := map[string]bool{}
		nameByID := map[string]string{}
		for _, e := range groups[k] {
			distinct[e.ID] = true
			if _, ok := nameByID[e.ID]; !ok {
				nameByID[e.ID] = e.Name
			}
		}
		ids := make([]string, 0, len(distinct))
		for id := range distinct {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			out = append(out, ImportConflict{
				Type:      "runtime",
				ID:        id,
				Reason:    ImportBlockedRuntimeNameTaken,
				Name:      nameByID[id],
				RelatedID: smallestOther(distinct, id),
			})
		}
	}
	return out
}

// ─── Instance CRUD ───

func (r *JSONRepository) CreateInstance(e *LaunchInstanceEntry) error {
	return r.Create(e)
}

func (r *JSONRepository) GetInstance(id string) (*LaunchInstanceEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, e := range r.instances {
		if e.ID == id {
			cp := *e
			return &cp, nil
		}
	}
	return nil, fmt.Errorf("instance not found: %s", id)
}

func (r *JSONRepository) UpdateInstance(e *LaunchInstanceEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, x := range r.instances {
		if x.ID == e.ID {
			cp := *e
			previous := r.instances[i]
			r.instances[i] = &cp
			if err := r.saveLocked(); err != nil {
				r.instances[i] = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("instance not found: %s", e.ID)
}

func (r *JSONRepository) DeleteInstance(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, e := range r.instances {
		if e.ID == id {
			previous := make([]*LaunchInstanceEntry, len(r.instances))
			copy(previous, r.instances)
			r.instances = append(r.instances[:i], r.instances[i+1:]...)
			if err := r.saveLocked(); err != nil {
				r.instances = previous
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("instance not found: %s", id)
}

func (r *JSONRepository) ListInstances() ([]*LaunchInstanceEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*LaunchInstanceEntry, len(r.instances))
	for i, e := range r.instances {
		cp := *e
		out[i] = &cp
	}
	return out, nil
}

// ─── InstanceStore compatibility ───

func (r *JSONRepository) Create(e *LaunchInstanceEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	for i, x := range r.instances {
		if x.ID == e.ID {
			cp := *e
			r.instances[i] = &cp
			if err := r.saveLocked(); err != nil {
				r.instances[i] = x
				return err
			}
			return nil
		}
	}
	previous := r.instances
	cp := *e
	r.instances = append(r.instances, &cp)
	if err := r.saveLocked(); err != nil {
		r.instances = previous
		return err
	}
	return nil
}

func (r *JSONRepository) Get(id string) (*LaunchInstanceEntry, error) {
	return r.GetInstance(id)
}

func (r *JSONRepository) Update(e *LaunchInstanceEntry) error {
	return r.UpdateInstance(e)
}

func (r *JSONRepository) Delete(id string) error {
	return r.DeleteInstance(id)
}

func (r *JSONRepository) List() ([]*LaunchInstanceEntry, error) {
	return r.ListInstances()
}

func (r *JSONRepository) ListByModelID(modelID string) ([]*LaunchInstanceEntry, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []*LaunchInstanceEntry
	for _, e := range r.instances {
		if e.ModelID == modelID {
			cp := *e
			out = append(out, &cp)
		}
	}
	return out, nil
}

// ─── Launch instance aliases ───

func (r *JSONRepository) CreateLaunchInstance(e *LaunchInstanceEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e.ID == "" {
		e.ID = r.idGenerator()
	}
	now := time.Now()
	e.CreatedAt = now
	e.UpdatedAt = now
	for _, x := range r.instances {
		if x.ID == e.ID {
			return fmt.Errorf("instance already exists: %s", e.ID)
		}
	}
	cp := *e
	previous := r.instances
	r.instances = append(r.instances, &cp)
	if err := r.saveLocked(); err != nil {
		r.instances = previous
		return err
	}
	return nil
}

func (r *JSONRepository) GetLaunchInstance(id string) (*LaunchInstanceEntry, error) {
	return r.Get(id)
}

func (r *JSONRepository) UpdateLaunchInstance(e *LaunchInstanceEntry) error {
	return r.Update(e)
}

func (r *JSONRepository) DeleteLaunchInstance(id string) error {
	return r.Delete(id)
}

func (r *JSONRepository) ListLaunchInstances() ([]*LaunchInstanceEntry, error) {
	return r.List()
}

// ─── Utility ───

func (r *JSONRepository) ValidateCrossReferences(ctx context.Context) error {
	r.mu.RLock()
	defer r.mu.RUnlock()

	rtSet := make(map[string]bool, len(r.runtimes))
	for _, rt := range r.runtimes {
		rtSet[rt.ID] = true
	}

	for _, m := range r.models {
		if !rtSet[m.RuntimeID] {
			return fmt.Errorf("model %s references missing runtime %s", m.ID, m.RuntimeID)
		}
	}

	return nil
}

func (r *JSONRepository) CountActiveInstances() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	count := 0
	for _, e := range r.instances {
		if domain.InstanceState(e.State).IsInFlight() {
			count++
		}
	}
	return count
}

// ─── ID generation ───

// idSeq makes generated ids unique even when several are minted within the
// same time.Now() tick (ADR 013 D1 mints one entry id per pipeline entry in a
// tight loop). The ent_ prefix is preserved.
var idSeq uint64

func generateID() string {
	n := atomic.AddUint64(&idSeq, 1)
	return fmt.Sprintf("ent_%d_%d", time.Now().UnixNano(), n)
}
