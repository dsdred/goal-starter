package domain

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"
)

// validInstruction is the minimal valid Definition used as the mutation base:
// input -> query -> output, one typed input, one declared output field,
// ratified execution bounds.
func validInstruction() *InstructionEntry {
	return &InstructionEntry{
		Name:          "check_resources",
		Title:         "Check resources",
		Description:   "GPU/RAM summary before start",
		FormatVersion: InstructionFormatVersionCurrent,
		Revision:      1,
		Inputs: []InstructionInput{
			{Name: "model_id", Type: InstructionInputTypeString, Required: true},
		},
		Outputs: []InstructionOutputField{
			{Name: "summary", Type: InstructionInputTypeJSON},
		},
		Blocks: []InstructionBlock{
			{ID: "in1", Type: BlockTypeInput},
			{ID: "q1", Type: BlockTypeQueryResources},
			{ID: "out1", Type: BlockTypeOutput},
		},
		Edges: []InstructionEdge{
			{From: "in1", To: "q1"},
			{From: "q1", To: "out1"},
		},
		Execution: InstructionExecution{
			TimeoutSeconds: InstructionTimeoutDefault,
			MaxSteps:       InstructionMaxStepsDefault,
		},
		CreatedAt: time.Now(),
		UpdatedAt: time.Now(),
	}
}

func TestValidateInstruction_Valid(t *testing.T) {
	if err := ValidateInstruction(validInstruction()); err != nil {
		t.Fatalf("valid definition rejected: %v", err)
	}
	// Layout is non-semantic: its presence (or stale content) never blocks
	// validation (ADR 029 D-3/D-4).
	e := validInstruction()
	e.Layout = &InstructionLayout{
		Blocks:   map[string]InstructionBlockLayout{"stale": {X: 1, Y: 2}},
		Viewport: InstructionViewport{Zoom: 1.5},
	}
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("layout must not affect validation: %v", err)
	}
}

func TestValidateInstruction_NameRules(t *testing.T) {
	cases := []struct {
		name    string
		given   string
		wantErr string // "" = must pass
	}{
		{"three chars", "abc", ""},
		{"64 chars", strings.Repeat("a", 64), ""},
		{"digits and separators", "check_v2-res", ""},
		{"starts with digit", "1a_b", ""},
		{"too short", "ab", "invalid_name"},
		{"65 chars", strings.Repeat("a", 65), "invalid_name"},
		{"leading hyphen", "-abc", "invalid_name"},
		{"leading underscore", "_abc", "invalid_name"},
		{"uppercase", "Check", "invalid_name"},
		{"space", "check resources", "invalid_name"},
		{"empty", "", "invalid_name"},
		{"dot", "check.res", "invalid_name"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := validInstruction()
			e.Name = tc.given
			err := ValidateInstruction(e)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("name %q rejected: %v", tc.given, err)
				}
				return
			}
			if err == nil || !strings.HasPrefix(err.Error(), tc.wantErr) {
				t.Fatalf("name %q: error = %v, want prefix %q", tc.given, err, tc.wantErr)
			}
		})
	}
}

func TestValidateInstruction_TitleAndDescription(t *testing.T) {
	e := validInstruction()
	e.Title = ""
	assertReason(t, ValidateInstruction(e), "invalid_title")

	e = validInstruction()
	e.Title = strings.Repeat("т", InstructionTitleMaxLen+1)
	assertReason(t, ValidateInstruction(e), "invalid_title")

	e = validInstruction()
	e.Description = strings.Repeat("x", InstructionDescriptionMaxLen+1)
	assertReason(t, ValidateInstruction(e), "invalid_description")
}

func TestValidateInstruction_FormatVersionAndRevision(t *testing.T) {
	e := validInstruction()
	e.FormatVersion = 0
	assertReason(t, ValidateInstruction(e), "unsupported_format_version")

	e = validInstruction()
	e.FormatVersion = 2
	assertReason(t, ValidateInstruction(e), "unsupported_format_version")

	e = validInstruction()
	e.Revision = -1
	assertReason(t, ValidateInstruction(e), "invalid_revision")
}

func TestValidateInstruction_Inputs(t *testing.T) {
	e := validInstruction()
	e.Inputs = append(e.Inputs, InstructionInput{Name: "model_id", Type: InstructionInputTypeString})
	assertReason(t, ValidateInstruction(e), "duplicate_input")

	e = validInstruction()
	e.Inputs = append(e.Inputs, InstructionInput{Name: "bad name", Type: InstructionInputTypeString})
	assertReason(t, ValidateInstruction(e), "invalid_input")

	e = validInstruction()
	e.Inputs = append(e.Inputs, InstructionInput{Name: "mode", Type: "integer"})
	assertReason(t, ValidateInstruction(e), "invalid_input")

	// Default must parse and match the declared type.
	e = validInstruction()
	e.Inputs[0].Default = json.RawMessage(`42`)
	assertReason(t, ValidateInstruction(e), "invalid_input")

	e = validInstruction()
	e.Inputs[0].Default = json.RawMessage(`"ok"`)
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("string default on string input rejected: %v", err)
	}

	e = validInstruction()
	e.Inputs[0].Default = json.RawMessage(`{invalid`)
	assertReason(t, ValidateInstruction(e), "invalid_input")

	// Over the limit.
	e = validInstruction()
	for i := 0; i < InstructionMaxInputs+1; i++ {
		e.Inputs = append(e.Inputs, InstructionInput{Name: fieldN(i), Type: InstructionInputTypeString})
	}
	assertReason(t, ValidateInstruction(e), "too_many_inputs")
}

func fieldN(i int) string {
	return "f" + string(rune('a'+i%26)) + string(rune('a'+(i/26)%26)) + string(rune('0'+i%10)) + "x"
}

func TestValidateInstruction_Outputs(t *testing.T) {
	e := validInstruction()
	e.Outputs = append(e.Outputs, InstructionOutputField{Name: "summary", Type: InstructionInputTypeString})
	assertReason(t, ValidateInstruction(e), "duplicate_output_field")

	e = validInstruction()
	e.Outputs = append(e.Outputs, InstructionOutputField{Name: "state", Type: "text"})
	assertReason(t, ValidateInstruction(e), "invalid_output_field")

	e = validInstruction()
	for i := 0; i < InstructionMaxOutputs; i++ {
		e.Outputs = append(e.Outputs, InstructionOutputField{Name: outN(i), Type: InstructionInputTypeString})
	}
	assertReason(t, ValidateInstruction(e), "too_many_outputs")
}

func outN(i int) string {
	return "o" + string(rune('a'+i%26)) + string(rune('a'+(i/26)%26)) + string(rune('0'+i%10)) + "y"
}

func TestValidateInstruction_Blocks(t *testing.T) {
	e := validInstruction()
	e.Blocks = nil
	assertReason(t, ValidateInstruction(e), "invalid_blocks")

	e = validInstruction()
	e.Blocks = append(e.Blocks, InstructionBlock{ID: "in1", Type: BlockTypeInput})
	assertReason(t, ValidateInstruction(e), "duplicate_block_id")

	e = validInstruction()
	e.Blocks = append(e.Blocks, InstructionBlock{ID: "Bad ID", Type: BlockTypeInput})
	assertReason(t, ValidateInstruction(e), "invalid_block_id")

	e = validInstruction()
	e.Blocks[0].Type = "goalm.wait.ready"
	assertReason(t, ValidateInstruction(e), "unknown_block_type")

	e = validInstruction()
	e.Blocks[0].Config = json.RawMessage(`[1,2]`)
	assertReason(t, ValidateInstruction(e), "invalid_block_config")

	e = validInstruction()
	e.Blocks[0].Config = json.RawMessage(`{"command_id": "c1"}`)
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("object config rejected: %v", err)
	}

	e = validInstruction()
	for i := 0; i < InstructionMaxBlocks+1; i++ {
		e.Blocks = append(e.Blocks, InstructionBlock{ID: blockN(i), Type: BlockTypeInput})
	}
	assertReason(t, ValidateInstruction(e), "too_many_blocks")
}

func blockN(i int) string {
	return "b" + string(rune('a'+i%26)) + string(rune('a'+(i/26)%26)) + string(rune('0'+i%10)) + "z"
}

func TestValidateInstruction_OutputBlockRules(t *testing.T) {
	e := validInstruction()
	e.Blocks = append(e.Blocks, InstructionBlock{ID: "out2", Type: BlockTypeOutput})
	e.Edges = append(e.Edges, InstructionEdge{From: "out2", To: "q1"})
	// Two output blocks is rejected before the sink rule matters.
	assertReason(t, ValidateInstruction(e), "duplicate_output_block")

	e = validInstruction()
	e.Edges = append(e.Edges, InstructionEdge{From: "out1", To: "q1"})
	assertReason(t, ValidateInstruction(e), "output_block_not_sink")
}

func TestValidateInstruction_Edges(t *testing.T) {
	e := validInstruction()
	e.Edges = append(e.Edges, InstructionEdge{From: "in1", To: "ghost"})
	assertReason(t, ValidateInstruction(e), "unknown_edge_endpoint")

	e = validInstruction()
	e.Edges = append(e.Edges, InstructionEdge{From: "ghost", To: "in1"})
	assertReason(t, ValidateInstruction(e), "unknown_edge_endpoint")

	e = validInstruction()
	e.Edges = append(e.Edges, InstructionEdge{From: "in1", To: "q1"})
	assertReason(t, ValidateInstruction(e), "duplicate_edge")

	// Non-condition sources must omit from_port.
	e = validInstruction()
	e.Edges[0].FromPort = BlockPortTrue
	assertReason(t, ValidateInstruction(e), "invalid_port")

	// Condition sources must name true/false.
	e = validInstruction()
	e.Blocks = []InstructionBlock{
		{ID: "c1", Type: BlockTypeLogicCondition},
		{ID: "out1", Type: BlockTypeOutput},
	}
	e.Edges = []InstructionEdge{{From: "c1", To: "out1"}}
	assertReason(t, ValidateInstruction(e), "invalid_port")

	e.Edges = []InstructionEdge{
		{From: "c1", FromPort: BlockPortTrue, To: "out1"},
		{From: "c1", FromPort: BlockPortFalse, To: "out1"},
	}
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("valid condition ports rejected: %v", err)
	}

	e = validInstruction()
	e.Blocks = append(e.Blocks, InstructionBlock{ID: "c1", Type: BlockTypeLogicCondition})
	e.Edges = []InstructionEdge{
		{From: "in1", To: "c1"},
		{From: "c1", FromPort: "yes", To: "out1"},
		{From: "c1", FromPort: BlockPortFalse, To: "out1"},
	}
	assertReason(t, ValidateInstruction(e), "invalid_port")
}

func TestValidateInstruction_Cycle(t *testing.T) {
	e := validInstruction()
	e.Blocks = []InstructionBlock{
		{ID: "a", Type: BlockTypeInput},
		{ID: "b", Type: BlockTypeInput},
	}
	e.Edges = []InstructionEdge{{From: "a", To: "b"}, {From: "b", To: "a"}}
	assertReason(t, ValidateInstruction(e), "cycle_detected")

	e = validInstruction()
	e.Edges = []InstructionEdge{{From: "in1", To: "in1"}}
	assertReason(t, ValidateInstruction(e), "cycle_detected")
}

func TestValidateInstruction_ExecutionBounds(t *testing.T) {
	e := validInstruction()
	e.Execution.TimeoutSeconds = 0
	assertReason(t, ValidateInstruction(e), "invalid_execution_bounds")

	e = validInstruction()
	e.Execution.TimeoutSeconds = InstructionTimeoutMax + 1
	assertReason(t, ValidateInstruction(e), "invalid_execution_bounds")

	e = validInstruction()
	e.Execution.MaxSteps = 0
	assertReason(t, ValidateInstruction(e), "invalid_execution_bounds")

	e = validInstruction()
	e.Execution.MaxSteps = InstructionMaxStepsMax + 1
	assertReason(t, ValidateInstruction(e), "invalid_execution_bounds")
}

func TestValidateInstruction_SizeLimit(t *testing.T) {
	e := validInstruction()
	huge := `{"blob":"` + strings.Repeat("x", InstructionMaxDefinitionBytes) + `"}`
	e.Blocks[0].Config = json.RawMessage(huge)
	assertReason(t, ValidateInstruction(e), "definition_too_large")
}

func TestInstructionClone_DeepCopy(t *testing.T) {
	e := validInstruction()
	e.Inputs[0].Default = json.RawMessage(`"v1"`)
	e.Blocks[0].Config = json.RawMessage(`{"k":1}`)
	e.Layout = &InstructionLayout{Blocks: map[string]InstructionBlockLayout{"in1": {X: 10, Y: 20}}}

	cp := e.Clone()
	if cp == e {
		t.Fatal("Clone must return a distinct pointer")
	}
	// Mutate every nested structure of the clone; the original must not move.
	cp.Inputs[0].Default[0] = 'X' // "v1" -> "Xv1"
	cp.Blocks[0].Config[5] = '2'  // {"k":1} -> {"k":2}
	cp.Edges[0].To = "hijacked"
	cp.Layout.Blocks["in1"] = InstructionBlockLayout{X: 999}
	cp.Layout.Blocks["new"] = InstructionBlockLayout{X: 1, Y: 1}

	if string(e.Inputs[0].Default) != `"v1"` {
		t.Fatalf("input default aliased: %s", e.Inputs[0].Default)
	}
	if string(e.Blocks[0].Config) != `{"k":1}` {
		t.Fatalf("block config aliased: %s", e.Blocks[0].Config)
	}
	if e.Edges[0].To != "q1" {
		t.Fatalf("edges aliased: %+v", e.Edges)
	}
	if e.Layout.Blocks["in1"].X != 10 || len(e.Layout.Blocks) != 1 {
		t.Fatalf("layout aliased: %+v", e.Layout.Blocks)
	}
	var nilEntry *InstructionEntry
	if nilEntry.Clone() != nil {
		t.Fatal("Clone(nil) must be nil")
	}
	var nilLayout *InstructionLayout
	if nilLayout.Clone() != nil {
		t.Fatal("Clone(nil layout) must be nil")
	}
}

func TestInstructionSemanticEqual(t *testing.T) {
	a := validInstruction()
	b := a.Clone()
	if !InstructionSemanticEqual(a, b) {
		t.Fatal("clone must be semantically equal")
	}
	// Layout, timestamps, ID and revision never count as semantic change.
	b.Revision = 7
	b.CreatedAt = a.CreatedAt.Add(time.Hour)
	b.UpdatedAt = a.UpdatedAt.Add(time.Hour)
	b.ID = "other-id"
	b.Layout = &InstructionLayout{Blocks: map[string]InstructionBlockLayout{"in1": {X: 5, Y: 5}}}
	if !InstructionSemanticEqual(a, b) {
		t.Fatal("layout/timestamp/id/revision differences must not count as semantic change")
	}
	// Real semantic changes do.
	c := b.Clone()
	c.Title = "Different"
	if InstructionSemanticEqual(a, c) {
		t.Fatal("title change must count")
	}
	c = b.Clone()
	c.Execution.TimeoutSeconds = 60
	if InstructionSemanticEqual(a, c) {
		t.Fatal("execution change must count")
	}
	c = b.Clone()
	c.AgentVisible = true
	if InstructionSemanticEqual(a, c) {
		t.Fatal("agent_visible change must count")
	}
	c = b.Clone()
	c.Inputs[0].Default = json.RawMessage(`"other"`)
	if InstructionSemanticEqual(a, c) {
		t.Fatal("input default change must count")
	}
}

func assertReason(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected rejection with reason %q, got nil", want)
	}
	if !strings.HasPrefix(err.Error(), want) {
		t.Fatalf("error = %q, want prefix %q", err.Error(), want)
	}
}

// TestValidateInstructionLayout is the bounded I-1 review C contract: the
// persisted layout shape is bounded (entry count, finite in-range coordinates,
// bounded zoom) and every violation is a bounded reason token. A nil layout is
// valid ("cleared"); a zero Zoom means "view state not set".
func TestValidateInstructionLayout(t *testing.T) {
	if err := ValidateInstructionLayout(nil); err != nil {
		t.Fatalf("nil layout must be valid, got %v", err)
	}
	ok := &InstructionLayout{
		Blocks:   map[string]InstructionBlockLayout{"in1": {X: 10, Y: -20}, "q1": {X: 0, Y: 0}},
		Viewport: InstructionViewport{Zoom: 1, X: 5, Y: 5},
	}
	if err := ValidateInstructionLayout(ok); err != nil {
		t.Fatalf("valid layout rejected: %v", err)
	}
	// Zero zoom (unset) with finite coords is valid.
	if err := ValidateInstructionLayout(&InstructionLayout{Blocks: map[string]InstructionBlockLayout{"a": {X: 1, Y: 1}}}); err != nil {
		t.Fatalf("zero-zoom layout must be valid, got %v", err)
	}

	// Entry-count bound.
	tooMany := &InstructionLayout{Blocks: map[string]InstructionBlockLayout{}}
	for i := 0; i <= InstructionLayoutMaxBlocks; i++ {
		tooMany.Blocks[string(rune('a'+i%26))+itoa(i)] = InstructionBlockLayout{X: 1, Y: 1}
	}
	assertReason(t, ValidateInstructionLayout(tooMany), "layout_too_many_blocks")

	// Non-finite and out-of-range coordinates.
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Blocks: map[string]InstructionBlockLayout{"a": {X: math.NaN(), Y: 0}}}), "invalid_layout_coordinates")
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Blocks: map[string]InstructionBlockLayout{"a": {X: math.Inf(1), Y: 0}}}), "invalid_layout_coordinates")
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Blocks: map[string]InstructionBlockLayout{"a": {X: InstructionLayoutCoordLimit + 1, Y: 0}}}), "invalid_layout_coordinates")
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Blocks: map[string]InstructionBlockLayout{"a": {X: 0, Y: -InstructionLayoutCoordLimit - 1}}}), "invalid_layout_coordinates")
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Viewport: InstructionViewport{X: math.Inf(-1), Y: 0}}), "invalid_layout_coordinates")

	// Zoom bounds (finite, 0..InstructionLayoutZoomMax).
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Viewport: InstructionViewport{Zoom: -0.5}}), "invalid_layout_zoom")
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Viewport: InstructionViewport{Zoom: InstructionLayoutZoomMax + 1}}), "invalid_layout_zoom")
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{Viewport: InstructionViewport{Zoom: math.NaN()}}), "invalid_layout_zoom")
}

// TestValidateInstructionLayoutVisualMetadata is the bounded contract for the
// I-5A FIX-23/FIX-24 editor visual metadata (Owner-ratified 2026-12-10): the
// per-block comment is rune-length bounded, the per-edge color token belongs to
// the closed palette ("" = no custom color), and the edge entry count is
// bounded. Every violation is a bounded reason token; the metadata survives the
// JSON round trip unchanged (the persisted storage contract).
func TestValidateInstructionLayoutVisualMetadata(t *testing.T) {
	ok := &InstructionLayout{
		Blocks: map[string]InstructionBlockLayout{
			"in1": {X: 0, Y: 0, Comment: "Комментарий пользователя"},
		},
		Edges: map[string]InstructionEdgeVisual{
			"in1||out1": {Color: "green"},
			"q1||true":  {Color: ""},
		},
	}
	if err := ValidateInstructionLayout(ok); err != nil {
		t.Fatalf("valid visual metadata rejected: %v", err)
	}
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{
		Blocks: map[string]InstructionBlockLayout{"a": {X: 0, Y: 0, Comment: strings.Repeat("я", InstructionLayoutCommentMaxRunes+1)}},
	}), "layout_comment_too_long")
	if err := ValidateInstructionLayout(&InstructionLayout{
		Blocks: map[string]InstructionBlockLayout{"a": {X: 0, Y: 0, Comment: strings.Repeat("я", InstructionLayoutCommentMaxRunes)}},
	}); err != nil {
		t.Fatalf("comment at the bound must be valid, got %v", err)
	}
	assertReason(t, ValidateInstructionLayout(&InstructionLayout{
		Edges: map[string]InstructionEdgeVisual{"e": {Color: "magenta"}},
	}), "layout_invalid_edge_color")
	tooMany := &InstructionLayout{Edges: map[string]InstructionEdgeVisual{}}
	for i := 0; i <= InstructionLayoutMaxEdges; i++ {
		tooMany.Edges["e"+itoa(i)] = InstructionEdgeVisual{Color: "red"}
	}
	assertReason(t, ValidateInstructionLayout(tooMany), "layout_too_many_edges")

	raw, err := json.Marshal(ok)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	back := &InstructionLayout{}
	if err := json.Unmarshal(raw, back); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if back.Blocks["in1"].Comment != ok.Blocks["in1"].Comment || back.Edges["in1||out1"].Color != "green" {
		t.Fatalf("visual metadata lost in the JSON round trip: %s", raw)
	}
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b []byte
	for i > 0 {
		b = append([]byte{byte('0' + i%10)}, b...)
		i /= 10
	}
	return string(b)
}

// --- MMRR-06 Cycle F2 / ARB-07: the Definition size limit never counts Layout ---

// largeBoundedLayout builds an admissible visual decoration: every entry sits
// within the standalone Layout bounds (count, coordinates, the per-block
// comment rune limit), while `entries` maximum-length comments push the FULL
// serialized entry (Definition + Layout) past the 256 KiB Definition limit.
func largeBoundedLayout(entries int) *InstructionLayout {
	blocks := make(map[string]InstructionBlockLayout, entries)
	comment := strings.Repeat("я", InstructionLayoutCommentMaxRunes)
	for i := 0; i < entries; i++ {
		blocks["pad"+itoa(i)] = InstructionBlockLayout{X: float64(i), Y: 1, Comment: comment}
	}
	return &InstructionLayout{Blocks: blocks, Viewport: InstructionViewport{X: 1, Y: 0, Zoom: 1}}
}

// TestValidateInstruction_LargeBoundedLayoutDoesNotBlock is the ARB-07
// contract (ADR 029 D-4 + clarification A.4: validation and the engine never
// read Layout): the 256 KiB limit bounds the serialized DEFINITION. An
// admissible decoration must never make an executable Definition
// unadmissible. RED on the pre-fix bytes: validateInstructionSize marshalled
// the whole entry including Layout -> definition_too_large.
func TestValidateInstruction_LargeBoundedLayoutDoesNotBlock(t *testing.T) {
	e := validInstruction()
	e.Layout = largeBoundedLayout(100)
	if err := ValidateInstructionLayout(e.Layout); err != nil {
		t.Fatalf("the decoration must be admissible on its own (standalone bounds): %v", err)
	}
	// Fixture sanity: the FULL serialization really exceeds the limit while the
	// semantic projection (Layout removed) does not - the defect trigger is real.
	full, err := json.Marshal(e)
	if err != nil {
		t.Fatalf("marshal full entry: %v", err)
	}
	projEntry := *e
	projEntry.Layout = nil
	proj, err := json.Marshal(&projEntry)
	if err != nil {
		t.Fatalf("marshal projection: %v", err)
	}
	if len(full) <= InstructionMaxDefinitionBytes {
		t.Fatalf("fixture defect: full serialization %d bytes does not exceed the %d-byte limit", len(full), InstructionMaxDefinitionBytes)
	}
	if len(proj) > InstructionMaxDefinitionBytes {
		t.Fatalf("fixture defect: definition projection %d bytes exceeds the %d-byte limit", len(proj), InstructionMaxDefinitionBytes)
	}
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("ARB-07 defect: an admissible layout made the Definition unadmissible: %v", err)
	}
}

// TestValidateInstruction_StandaloneLayoutLimitsStillEnforced is the ARB-07
// preservation leg: the size-projection fix must NOT weaken the standalone
// Layout bounds (still enforced at every layout write) and must NOT make
// Layout block Definition validation either (D-4: over-bound layouts are
// rejected by their own check, never by the semantic one).
func TestValidateInstruction_StandaloneLayoutLimitsStillEnforced(t *testing.T) {
	tooManyBlocks := largeBoundedLayout(InstructionLayoutMaxBlocks + 1)
	assertReason(t, ValidateInstructionLayout(tooManyBlocks), "layout_too_many_blocks")
	longComment := &InstructionLayout{
		Blocks: map[string]InstructionBlockLayout{"in1": {X: 1, Y: 1, Comment: strings.Repeat("я", InstructionLayoutCommentMaxRunes+1)}},
	}
	assertReason(t, ValidateInstructionLayout(longComment), "layout_comment_too_long")

	e := validInstruction()
	e.Layout = tooManyBlocks
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("definition validation must not read layout (D-4): %v", err)
	}
	e.Layout = longComment
	if err := ValidateInstruction(e); err != nil {
		t.Fatalf("definition validation must not read layout (D-4): %v", err)
	}
}
