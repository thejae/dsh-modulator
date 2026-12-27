// JSDoc typedef declarations for Pi Modulator v2 contracts.
// Zero runtime footprint; imported by Wave 1 modules for type-checking and documentation.

/**
 * @typedef {'chat' | 'build' | 'review'} Role
 * @typedef {'start' | 'tool_call' | 'tool_result' | 'finish'} EventType
 * @typedef {'attempt' | 'accepted' | 'cancelled' | 'timeout'} FinishStatus
 * @typedef {'reply' | 'completion_tool' | 'stop' | 'review_verdict'} FinishKind
 * @typedef {'pass' | 'needs-fix'} ReviewVerdict
 * @typedef {'pass' | 'needs-fix' | 'failed' | 'cancelled' | 'timeout'} ReviewOutcomeVerdict
 * @typedef {'universal' | 'stack' | 'team'} PackLayer
 * @typedef {'tell' | 'change' | 'refuse' | 'review'} ActionType
 * @typedef {'start' | 'input' | 'output' | 'call' | 'finish' | 'review'} ActionTarget
 * @typedef {'input' | 'output'} TransformTarget
 * @typedef {'tell' | 'change_input' | 'change_output' | 'refuse_call' | 'refuse_finish' | 'isolated_review' | 'cancel_observation'} CapabilityFlag
 * @typedef {'active' | 'silent' | 'replay'} RecordMode
 * @typedef {'selected' | 'suppressed'} DecisionStatus
 * @typedef {'proposed' | 'delivered' | 'failed' | 'not_attempted'} DeliveryStatus
 * @typedef {'within_window' | 'late_pass' | 'miss' | 'incomplete' | 'unknown' | 'unmeasured' | 'none'} ResponseStatus
 */

/**
 * @typedef {object} ValidationIssue
 * @property {string} code
 * @property {string} path
 * @property {string} message
 * @property {string} [rule_id]
 */

/**
 * @typedef {object} ValidationResult
 * @property {boolean} ok
 * @property {string[]} errors
 * @property {ValidationIssue[]} issues
 */

/**
 * @typedef {object} EventObservations
 * @property {number} [elapsed_ms]
 * @property {number} [budget_elapsed_share]
 * @property {Array<{path: string, start_line?: number, end_line?: number, content: string, truncated?: boolean, parse_ok?: boolean, parse_error?: string|null, content_sha256?: string}>} [file_excerpts]
 * @property {Array<{path: string, entries: string[], truncated?: boolean}>} [directory_listings]
 * @property {{head_sha?: string, branch?: string, dirty?: boolean, changed_files?: string[], untracked_files?: string[], diff_lines?: number, diff_sha256?: string, diff_read_sha256?: string|null, problems?: string[], review_base_sha?: string, review_sha256?: string, unreviewable_commits?: boolean}} [git]
 * @property {Array<{command: string, passed: boolean|null, exit_code?: number|null, target?: string, revision_sha256?: string, failed_cases?: string[], passed_cases?: string[], cases_omitted?: boolean}>} [test_runs]
 * @property {Record<string, string|number|boolean|string[]>} [facts]
 * @property {string[]} [missing_observations]
 */

/**
 * @typedef {object} ModulatorEvent
 * @property {'pathguided-modulator-event/v2'} schema_version
 * @property {string} session_id
 * @property {string} phase
 * @property {Role} role
 * @property {number} turn
 * @property {number} seq
 * @property {EventType} type
 * @property {string} [model]
 * @property {string | null} [call_id]
 * @property {object} [start]
 * @property {string} [tool]
 * @property {Record<string, unknown>} [input]
 * @property {string} [path]
 * @property {string} [command]
 * @property {number} [call_index]
 * @property {number} [turn_call_count]
 * @property {boolean} [is_error]
 * @property {number | null} [exit_code]
 * @property {string} [output_excerpt]
 * @property {number} [output_bytes]
 * @property {number} [output_lines]
 * @property {boolean} [truncated]
 * @property {boolean} [cancelled]
 * @property {boolean} [timed_out]
 * @property {FinishStatus} [finish_status]
 * @property {FinishKind} [finish_kind]
 * @property {ReviewVerdict} [verdict]
 * @property {object} [review_result]
 * @property {string} [reason]
 * @property {EventObservations} [observations]
 * @property {object} [usage]
 * @property {string} [timestamp]
 * @property {boolean} [redacted]
 * @property {string} [incomplete_reason]
 * @property {number[]} [compacted_reminders] Sequence numbers of earlier events whose reminders a compaction removed.
 */

/**
 * @typedef {string | { include?: string[], exclude?: string[], exclude_group?: 'frontier' }} RuleModelCondition
 */

/**
 * @typedef {object} RuleWhen
 * @property {EventType} event
 * @property {Role | Role[]} [role]
 * @property {RuleModelCondition} [model]
 * @property {string} [detector]
 * @property {Record<string, string|number|boolean|string[]>} [params]
 * @property {string[]} [tool]
 * @property {string | string[]} [path]
 * @property {string | string[]} [command]
 * @property {ReviewVerdict} [verdict]
 * @property {FinishKind} [finish_kind]
 */

/**
 * @typedef {object} RuleDo
 * @property {string} [tell]
 * @property {string | { transform: string, params?: Record<string, string|number|boolean|string[]> }} [change]
 * @property {string} [refuse]
 * @property {string} [review]
 */

/**
 * @typedef {object} RuleExpect
 * @property {string} [detector]
 * @property {Record<string, string|number|boolean|string[]>} [params]
 * @property {string} [command]
 * @property {number} [within_turns]
 */

/**
 * @typedef {object} RuleDefinition
 * @property {string} id
 * @property {PackLayer} [pack]
 * @property {boolean} [enabled]
 * @property {string} [description]
 * @property {RuleWhen} when
 * @property {RuleDo} do
 * @property {RuleExpect} [expect]
 * @property {{ refuse: string, blocks_review?: boolean }} [if_ignored]
 * @property {{ per_session?: number, cooldown_turns?: number }} [limit]
 * @property {string[]} [tags]
 */

/**
 * @typedef {object} RulePack
 * @property {'pathguided-modulator-rule-pack/v2'} schema_version
 * @property {string} pack_id
 * @property {PackLayer} layer
 * @property {string} version
 * @property {string} owner
 * @property {string} [digest]
 * @property {string} [description]
 * @property {string[]} [disabled_rules]
 * @property {RuleDefinition[]} rules
 */

/**
 * @typedef {object} ResolvedRule
 * @property {RuleDefinition} rule
 * @property {string} pack_id
 * @property {PackLayer} pack_layer
 * @property {string} pack_version
 * @property {string} pack_digest
 */

/**
 * @typedef {object} PackExplainEntry
 * @property {string} rule_id
 * @property {'active' | 'overridden' | 'disabled' | 'rejected'} status
 * @property {string} pack_id
 * @property {PackLayer} pack_layer
 * @property {string} pack_version
 * @property {string} [reason]
 * @property {string} [overridden_by_pack_id]
 */

/**
 * @typedef {object} AdapterCapabilities
 * @property {'pathguided-modulator-adapter-capabilities/v2'} schema_version
 * @property {string} adapter_id
 * @property {string} adapter_version
 * @property {string} [display_name]
 * @property {Record<CapabilityFlag, boolean>} capabilities
 * @property {{ artifact_dir_outside_checkout?: boolean, local_records_default?: boolean }} [storage]
 * @property {object} budgets
 * @property {object} conflict_resolution
 */

/**
 * @typedef {object} InterventionRecord
 * @property {'pathguided-modulator-record/v2'} schema_version
 * @property {string} record_id
 * @property {string} session_id
 * @property {string} phase
 * @property {Role} role
 * @property {RecordMode} mode
 * @property {object} opportunity
 * @property {object} decision
 * @property {object} delivery
 * @property {object} response
 * @property {object} cost
 * @property {object} trace
 */

/**
 * @typedef {object} ParamSpec
 * @property {'integer' | 'number' | 'boolean' | 'string' | 'enum' | 'string_array'} type
 * @property {boolean} [required]
 * @property {number} [min]
 * @property {number} [max]
 * @property {readonly string[]} [values]
 * @property {number} [maxLength]
 * @property {number} [maxItems]
 */

/**
 * @typedef {object} DetectorDefinition
 * @property {string} name
 * @property {string} [description]
 * @property {readonly EventType[]} [events]
 * @property {boolean} [supportsExpect]
 * @property {boolean} [recheckAtFinish] Also run a `tool_result` trigger on the next finish attempt.
 *   Each match, including `additionalMatches`, then opens a check without a message.
 * @property {string} [requiresTrigger] The `when.detector` that a rule must use with this expectation detector.
 * @property {Record<string, ParamSpec>} [params]
 * @property {(params: object) => Array<{ path: string, message: string }>} [checkParams] Problems that the specs cannot express.
 * @property {readonly string[]} [providesFacts]
 * @property {(event: ModulatorEvent, state: object, paramsOrOrigin?: object) => boolean | { matched: boolean, unverifiable?: boolean, facts?: Record<string, string|number|boolean|string[]>, origin?: object }} [run]
 *   The `origin` fields from a trigger reach its expectation detector as part of the origin.
 */

/**
 * @typedef {object} TransformDefinition
 * @property {string} name
 * @property {string} [description]
 * @property {readonly TransformTarget[]} targets
 * @property {Record<string, ParamSpec>} [params]
 * @property {(payload: object, params?: object, context?: object) => object} [apply]
 */

/**
 * @typedef {object} RegistryInterface
 * @property {(def: DetectorDefinition) => void} registerDetector
 * @property {(name: string) => DetectorDefinition | undefined} getDetector
 * @property {(name: string) => boolean} hasDetector
 * @property {() => string[]} listDetectors
 * @property {(def: TransformDefinition) => void} registerTransform
 * @property {(name: string) => TransformDefinition | undefined} getTransform
 * @property {(name: string) => boolean} hasTransform
 * @property {() => string[]} listTransforms
 * @property {(name: string, meta?: object) => void} registerFact
 * @property {(name: string) => boolean} hasFact
 * @property {() => string[]} listFacts
 * @property {(name: string, params: object | undefined, pathPrefix?: string, ruleId?: string) => ValidationIssue[]} validateDetectorParams
 * @property {(name: string, params: object | undefined, pathPrefix?: string, ruleId?: string) => ValidationIssue[]} validateTransformParams
 */

/**
 * @typedef {object} EngineAction
 * @property {string} record_id
 * @property {string} rule_id
 * @property {string} pack_id
 * @property {PackLayer} pack_layer
 * @property {string} pack_version
 * @property {ActionType} action_type
 * @property {ActionTarget} target
 * @property {string} [message]
 * @property {string} [transform]
 * @property {Record<string, unknown>} [transform_params]
 * @property {string[]} [combined_rule_ids]
 * @property {string} [prompt_position]
 * @property {number} proposed_bytes
 */

/**
 * @typedef {object} EngineDecision
 * @property {string} session_id
 * @property {number} turn
 * @property {number} seq
 * @property {RecordMode} mode
 * @property {EngineAction[]} actions
 * @property {{ rule_id: string, obligation_id: string | null, reason: string, message: string, blocks_review: boolean }[]} [remaining_gaps] Finish checks still unresolved when no further refusal is allowed.
 * @property {boolean} [review_undetermined] There are changes, but a review rule could not tell whether they need a review.
 * @property {InterventionRecord[]} records
 */

/**
 * @typedef {object} AdapterDeliveryOutcome
 * @property {string} [record_id] Required when multiple deliveries of the same rule are pending.
 * @property {string} rule_id
 * @property {DeliveryStatus} status
 * @property {number} injected_bytes
 * @property {string | null} [failure_reason]
 * @property {string | null} [stored_artifact_path]
 * @property {{ before_sha256?: string, after_sha256?: string, summary: string } | null} [input_rewrite]
 */

/**
 * @typedef {object} EngineInterface
 * @property {string} version
 * @property {(event: ModulatorEvent) => EngineDecision} evaluate
 * @property {(outcomes: AdapterDeliveryOutcome[]) => void} reportDelivery
 * @property {() => Promise<void>} [flushRecords] Await queued asynchronous sink writes and propagate failures.
 * @property {() => InterventionRecord[]} getRecords
 * @property {() => PackExplainEntry[]} explain
 */

/**
 * @typedef {object} AdapterInterface
 * @property {() => AdapterCapabilities} getCapabilities
 * @property {(decision: EngineDecision, event: ModulatorEvent) => Promise<AdapterDeliveryOutcome[]> | AdapterDeliveryOutcome[]} applyDecision
 */

/**
 * @typedef {object} RecordSinkInterface
 * @property {(record: InterventionRecord) => void | Promise<void>} write Insert or replace the snapshot for record_id.
 * @property {() => InterventionRecord[]} readAll
 */

export const TYPES_CONTRACT_LOADED = true;
