# R-3.1 — GPU Process Mapping: Owner Acceptance (final closure)

**Статус:** **Owner Acceptance ВЫПОЛНЕНА владельцем 2026-12-06 — 10/10 PASS, R-3.1 ACCEPTED.**
Принята итоговая сборка `E:\tmp\r31polish\accept\goal.exe` (16 087 040 B, sha256
`d95aea5184d4bef8bc5d4d11a0d897850e264c6e6d12417113257ba5238e8416`) — размер и SHA256
подтверждены владельцем. R-3.1 **принята, но НЕ опубликована, НЕ выпущена и НЕ
CI-accepted**: коммит, публикация и релиз остаются отдельными вратами и остаются PENDING.

**Ссылки:** [ADR 025 D-9](../adr/025-gpu-telemetry-source.md) (наблюдаемая ассоциация ≠ владение/
размещение), [ADR 026](../adr/026-universal-resource-monitoring.md) (универсальный
`GET /api/v1/system/resources`, additive `association`-блок), [BACKLOG.md](../../BACKLOG.md)
строка R-3.1 (история раундов 1–5), [ROADMAP.md](../../ROADMAP.md) §GoAl 3 → Resource
Management (датированные слои 2026-12-03…2026-12-06), acceptance-сборка и скриншоты вне
репозитория: `E:\tmp\r31polish\accept\`, `E:\tmp\r31polish\acceptance-shots\`.

## 1. Критерии Owner Acceptance (10/10 PASS, 2026-12-06)

| # | Критерий Owner | Чем подтверждён |
|---|---|---|
| 1 | Производитель не дублируется в названии GPU | browser 20.16 (чип `NVIDIA` + имя `GeForce RTX 4090`), 20.17 (vendor-neutral join `Radeon RX 7900 XTX|GeForce RTX 4090|Arc A770`); скриншот `gpu-card-normal.png` |
| 2 | «Занято» слева, «Свободно» справа | browser 20.18 (геометрия space-between: left sub-row ≈ left edge блока, right ≈ right edge); скриншот |
| 3 | Температура слева, мощность справа | browser 20.19 (та же геометрия для строки temp/power); скриншот |
| 4 | Внешний вид карточек принят Owner | решение владельца 2026-12-06 (compact-карточка + финальная косметика, раунды 4–5) |
| 5 | Связанные процессы не сворачиваются при автообновлении | browser SECTION 19 (19.2: ≥3 реальных poll-циклов, раскрытое состояние сохранено) |
| 6 | Подробности процессов не сворачиваются при автообновлении | browser 19.3 (keyed по instance ID + PID; перестановка/исчезновение не переносят состояние) |
| 7 | Телеметрия продолжает обновляться | browser 19.4/19.5 (обновлённая телеметрия видима внутри раскрытого блока) |
| 8 | RU/EN отображаются корректно | browser 10.x/15.x/16.37–16.41/19.10/20.12; parity 475/475 (`TestI18nDictionariesParity` + leaf-count 475/475, 0 односторонних ключей) |
| 9 | Светлая и тёмная темы корректны | browser 16.44/16.45, 19.11, 20.14 (computed fill в dark) |
| 10 | Адаптивность подтверждена | browser 19.11/20.13/20.20 (overflow 0 px при 390 px) + прямой замер `gpu-card-narrow-390.png` |

## 2. Итоговая верификация (принятое состояние, 2026-12-06)

- `go test ./... -count=1`: **exit=0, 21 ok, 4 no-test-files, 0 FAIL**
  (лог `E:\tmp\r31polish\partC-full-suite.log`; первый полный прогон раунда без disclosed FAIL).
- Browser `resources`: **230/230 PASS, 0 FAIL, 0 SKIP** (SECTION 18 association, 19 disclosure,
  20 compact-card + финальная косметика; лог `E:\tmp\r31polish\partC-browser-resources.log`).
- `go vet`: Windows **PASS**, `GOOS=linux` **PASS**. `gofmt -l .`: **PASS** (пусто).
- Builds: Windows **PASS**, `GOOS=linux` **PASS**.
- RU/EN parity: **475/475**.
- Реальные циклы автообновления: **PASS** (≥3 poll-циклов, route-request-count deltas).
- Адаптивность 390 px: **overflow 0 px**.
- Owner Acceptance: **10/10 PASS**.
- После принятой сборки в репозитории изменились **только документы**
  (ROADMAP.md / BACKLOG.md / настоящий файл): `find -newer <accept-goal.exe>` даёт ровно эти
  пути; production- и test-исходники не менялись ⇒ тяжёлая цепочка повторно не запускалась.

## 3. Остаточные ограничения (сохраняются честно)

1. Ассоциация GPU↔процесс — **наблюдаемая**, не доказывает размещение модели
   (ADR 025 D-9); UI-примечание «observed association only — not proof of model placement»
   остаётся в контракте презентации.
2. **NVIDIA WDDM per-process VRAM недоступна** (`[N/A]` в `--query-compute-apps` — обычный
   случай Windows): per-edge VRAM рендерится только там, где источник её сообщил;
   отсутствие — это отсутствие, никогда не `0`.
3. **Windows PDH не является достоверным источником per-process VRAM** на проверенных
   физических хостах (диагностика `gpu_proc_diag v2`, 2026-12-05/06: per-process Dedicated
   Usage ≈ 270 336 B при adapter-level ≈ 23,81 GiB) ⇒ PDH **не внедрён** в production.
4. **Readiness модели не подтверждается состоянием `running`**: `running` выставляется в момент
   успешного spawn OS-процесса; readiness-концепта в домене нет (см. OPEN R-3.1A-ACC).
5. **Остаточная нестабильность fakegpu под синтетической нагрузкой: 2/75** (warm-spawn tail под
   8-burner насыщающей нагрузкой; не production-дефект; BACKLOG TEST-FLAKE-DIAG-01, signature 12).
6. **fakesys-флейк вне текущего scope**: `TestRunSystemChildTimeoutKillsChild`
   (`internal/platform/system_test.go`) — прежний class-C, не исправлялся в этом раунде.
7. **Linux race CI ещё не выполнен**: локальный `-race` недоступен (no cgo); race-доказательство
   авторитетно только в Linux CI, которое недостижимо до коммита/публикации.

## 4. История раундов (сохранена полностью)

Датированные слои ROADMAP/BACKLOG (2026-12-03 регистрация → 2026-12-06 пятый слой) сохраняют
все раунды: реализацию association-провайдера, физическую диагностику PDH/DXGI и решение «PDH не
внедрять», упрощение UI (раунд 2: collapsed-`<details>`, компактные чипы, одна view-note),
исправление disclosure-дефекта (раунд 3, RED/GREEN), compact GPU-карточку (раунд 4) и финальную
косметику + стабилизацию тестов (раунд 5), включая **отклонённые варианты интерфейса**
(отдельные VRAM-строки до compact-блока; repeated per-edge «VRAM —» до одной view-note) и все
диагностические результаты. Настоящий файл закрывает приёмку, не переписывая эти слои.

## 5. Следующие шаги (отдельные врата)

- **Commit Gate** («Разрешаю коммит.») → **Publication Gate** («Разрешаю публиковать.») →
  exact-SHA CI; до этого R-3.1 считается принятой, но не опубликованной.
- OPEN остаются отдельными строками: **R-3.1A-ACC** (first-launch model readiness),
  **R-3.2** (engine-specific telemetry), **TEST-FLAKE-DIAG-01** (остаточные сигнатуры);
  **G3-RES-03 не закрывается** (полный scope не выполнен); AMD / Intel / Apple providers
  отложены.
- После публикации R-3.1 и успешного CI следующий функциональный этап —
  **Instructions + Visual Editor**; релиз **v2.4.0** — после завершения визуального редактора
  инструкций. Текущий брендинг GoAl сохраняется; ребрендинг не начинается до отдельного разрешения Owner.