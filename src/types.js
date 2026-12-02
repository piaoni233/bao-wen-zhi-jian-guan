// @ts-check

/**
 * 全局 JSDoc 类型定义（对应详细设计 §1.4、§4.1、§5.1、§7）
 * 纯类型模块，无运行时副作用。
 */

/**
 * @typedef {'zhihu'|'xhs'} Platform
 */

/**
 * @typedef {'review'|'draft'} WorkMode
 */

/**
 * @typedef {'upvotes'|'views'|'collects'|'comments'|'endorseLikes'|'shares'|'title'|'published'|'categoryTag'} CanonicalField
 */

/**
 * @typedef {'error'|'warning'|'notice'} IssueSeverity
 */

/**
 * @typedef {Object} ParseIssue
 * @property {IssueSeverity} severity
 * @property {string} code
 * @property {number} blockIndex
 * @property {number} startLine
 * @property {number} line
 * @property {string} [fieldLabel]
 * @property {string} message
 * @property {string} [fixHint]
 */

/**
 * @typedef {Object} ParsedDate
 * @property {number} utcMs
 * @property {string} dateStr
 * @property {boolean} hasTime
 */

/**
 * @typedef {Object} ParsedAnswer
 * @property {number} blockIndex
 * @property {number} startLine
 * @property {Record<string, number>} [fieldLines]
 * @property {string} title
 * @property {string} publishedRaw
 * @property {number|null} publishedUtcMs
 * @property {string|null} publishedDateStr
 * @property {number} views
 * @property {number} upvotes
 * @property {number} collects
 * @property {number} comments
 * @property {number|null} endorseLikes
 * @property {number|null} shares
 * @property {string|null} categoryTag
 * @property {string[]} commentsText
 * @property {string[]} maskedCommentsText
 */

/**
 * @typedef {Object} ParseResult
 * @property {ParsedAnswer[]} items
 * @property {ParseIssue[]} blockingErrors
 * @property {ParseIssue[]} warnings
 * @property {ParseIssue[]} notices
 * @property {number} totalBlocks
 */

/**
 * @typedef {Object} ValidationResult
 * @property {boolean} canGenerate
 * @property {boolean} needsConfirmation
 * @property {boolean} canRank
 * @property {ParseIssue[]} blockingErrors
 * @property {ParseIssue[]} softWarnings
 * @property {ParseIssue[]} notices
 */

/**
 * @typedef {Object} AnswerMetrics
 * @property {ParsedAnswer} raw
 * @property {number|null} upvoteRate
 * @property {number|null} collectRate
 * @property {number|null} commentRate
 * @property {number|null} engagementRate
 * @property {number|null} collectUpvoteRatio
 * @property {number|null} ageDays
 * @property {boolean} isSmallSample
 * @property {boolean} isImmature
 * @property {number} rank
 */

/**
 * @typedef {Object} BatchTotals
 * @property {number} views
 * @property {number} upvotes
 * @property {number} collects
 * @property {number} comments
 * @property {number} interactions
 * @property {number} endorseLikes
 * @property {number} shares
 * @property {boolean} hasEndorseLikes
 * @property {boolean} hasShares
 */

/**
 * @typedef {Object} BatchMedians
 * @property {number|null} upvoteRate
 * @property {number|null} collectRate
 * @property {number|null} commentRate
 * @property {number|null} engagementRate
 */

/**
 * @typedef {Object} BatchTimeSpan
 * @property {number|null} spanDays
 * @property {string|null} earliestDate
 * @property {string|null} latestDate
 * @property {number|null} minAgeDays
 * @property {number|null} maxAgeDays
 * @property {boolean} hasLargeAgeSpread
 */

/**
 * @typedef {Object} BatchMetrics
 * @property {number} asOfUtcMs
 * @property {string} asOfDisplay
 * @property {AnswerMetrics[]} items
 * @property {AnswerMetrics[]} ranked
 * @property {BatchTotals} totals
 * @property {number|null} weightedEngagementRate
 * @property {BatchMedians} medians
 * @property {BatchTimeSpan} timeSpan
 */

/**
 * @typedef {'question_doubt'|'follow_up'|'urge_update'|'bookmark_mark'|'endorsement'|'unclassified'} CommentCategory
 */

/**
 * @typedef {Object} ClassifiedComment
 * @property {string} text
 * @property {CommentCategory} category
 * @property {string} label
 */

/**
 * @typedef {Object} CommentAnalysis
 * @property {number} total
 * @property {Record<CommentCategory, number>} counts
 * @property {ClassifiedComment[]} items
 */

/**
 * @typedef {'high'|'normal'|'low'|'na'} RelativeLevel
 */

/**
 * @typedef {Object} RelativeMetricEval
 * @property {number|null} ratioToMedian
 * @property {RelativeLevel} level
 * @property {string} description
 */

/**
 * @typedef {Object} AnswerDiagnosis
 * @property {string} title
 * @property {number} blockIndex
 * @property {RelativeMetricEval} upvoteRel
 * @property {RelativeMetricEval} collectRel
 * @property {RelativeMetricEval} commentRel
 * @property {RelativeMetricEval} engagementRel
 * @property {string} structureSignal
 * @property {CommentAnalysis} commentAnalysis
 * @property {string|null} categoryReferenceNote
 */

/**
 * @typedef {Object} RoleCard
 * @property {string} key
 * @property {string} roleTitle
 * @property {string} answerTitle
 * @property {number} blockIndex
 * @property {boolean} isImmature
 * @property {boolean} isSmallSample
 * @property {string[]} tiedTitles
 * @property {string[]} bullets
 * @property {number|null} [potentialGap]
 * @property {boolean} [isCombinedWithBest]
 */

/**
 * @typedef {'立即编辑原回答'|'下一篇回答应用'|'记录观察'} ActionPriority
 */

/**
 * @typedef {Object} ActionItem
 * @property {string} title
 * @property {string} problem
 * @property {string} evidence
 * @property {string} action
 * @property {ActionPriority} priority
 */

/**
 * 小红书行动优先级（详细设计 §2.3）。
 * @typedef {'立刻改'|'下一版改'|'记下来以后看'} XhsActionPriority
 */

/**
 * 小红书行动建议清单（最多 5 条，按优先级排序；字段与 ActionItem 对齐）。
 * @typedef {Object} XhsActionItem
 * @property {string} title
 * @property {string} problem
 * @property {string} evidence
 * @property {string} action
 * @property {XhsActionPriority} priority
 */

/**
 * 草稿诊断单维结果。
 * @typedef {Object} DraftDimensionResult
 * @property {string} key 维度键（title/opening/structure/keywords/risk/commentRisk/evidence）
 * @property {string} name 维度名
 * @property {number} weight 满分
 * @property {number} score 得分
 * @property {string[]} findings 发现（每条一句话）
 */

/**
 * 草稿诊断结果（本地确定性引擎）。
 * @typedef {Object} DraftCheckResult
 * @property {Platform} platform
 * @property {string} title
 * @property {string} [coverText] 小红书封面文案（可选）
 * @property {string} body
 * @property {number} totalScore 总分 0–100
 * @property {'优秀'|'良好'|'一般'|'偏弱'} tier 档位
 * @property {DraftDimensionResult[]} dimensions 各维得分
 * @property {string[]} coreIssues 核心问题（得分率最低的 3 个维度，各 1 条）
 * @property {Array<{word:string, count:number, category:string}>} bannedHits 命中的限流词（知乎为空）
 * @property {string[]} warnings 置顶警告（引流词 / 绝对化用语 / 无信源断言）
 */

/**
 * 草稿诊断报告模型（报告页渲染与 Markdown 导出共用）。
 * @typedef {Object} DraftReportModel
 * @property {Platform} platform
 * @property {string} title
 * @property {string} [coverText]
 * @property {number} totalScore
 * @property {'优秀'|'良好'|'一般'|'偏弱'} tier
 * @property {DraftDimensionResult[]} dimensions
 * @property {string[]} coreIssues
 * @property {Array<{word:string, count:number, category:string}>} bannedHits
 * @property {string[]} warnings
 * @property {number} createdAtUtcMs
 * @property {string} createdAtDisplay
 * @property {string} markdown
 */

/**
 * 小红书单篇笔记指标（点赞率/收藏率/评论率/互动率/收藏点赞比）。
 * @typedef {Object} XhsNoteMetrics
 * @property {ParsedAnswer} raw
 * @property {number} blockIndex
 * @property {string} title
 * @property {number} views
 * @property {number} likes
 * @property {number} collects
 * @property {number} comments
 * @property {number} shares
 * @property {number|null} likeRate
 * @property {number|null} collectRate
 * @property {number|null} commentRate
 * @property {number|null} engagementRate
 * @property {number|null} collectLikeRatio
 * @property {'优秀'|'良好'|'一般'|'偏弱'|'—'} engagementTier
 * @property {number|null} ageDays
 * @property {boolean} isSmallSample
 * @property {boolean} isImmature
 * @property {number|null} rank
 */

/**
 * 小红书整批笔记指标。
 * @typedef {Object} XhsBatchMetrics
 * @property {number|null} asOfUtcMs
 * @property {string|null} asOfDisplay
 * @property {XhsNoteMetrics[]} items
 * @property {XhsNoteMetrics[]} ranked
 * @property {{views:number, likes:number, collects:number, comments:number, interactions:number, shares:number, hasShares:boolean}} totals
 * @property {number|null} weightedEngagementRate
 * @property {{likeRate:number|null, collectRate:number|null, commentRate:number|null, engagementRate:number|null}} medians
 * @property {number|null} timeSpanDays
 * @property {string|null} earliestDate
 * @property {string|null} latestDate
 */

/**
 * 小红书单篇笔记诊断（相对位置 + 结构信号 + 提问评论）。
 * @typedef {Object} XhsNoteDiagnosis
 * @property {number} blockIndex
 * @property {string} title
 * @property {string|null} likeRel
 * @property {string|null} collectRel
 * @property {string|null} commentRel
 * @property {string|null} engagementRel
 * @property {string} structureSignal
 * @property {{total:number, questionCount:number, questions:string[]}} questionComments
 */

/**
 * 小红书整批诊断结果。
 * @typedef {Object} XhsDiagnosisResult
 * @property {boolean} canRank
 * @property {boolean} allSmallSample
 * @property {boolean} allEngagementTied
 * @property {number|null} engagementSpreadPp
 * @property {string[]} ageAndSampleWarnings
 * @property {XhsNoteDiagnosis[]} perNote
 * @property {{best: RoleCard|null, benchmark: RoleCard|null, worst: RoleCard|null}} roles
 * @property {string[]} specialNotes
 * @property {XhsActionItem[]} actions
 * @property {number} totalCandidateActions
 */

/**
 * @typedef {Object} HistoryBaseline
 * @property {number|null} medianEngagementRate
 * @property {number|null} medianUpvoteRate
 * @property {number|null} medianCollectRate
 * @property {number|null} medianCommentRate
 * @property {number} sampleCount
 * @property {Record<string, {sampleCount: number, medianEngagementRate: number|null}>} [byCategory]
 */

/**
 * @typedef {Object} DiagnosisResult
 * @property {boolean} canRank
 * @property {boolean} allSmallSample
 * @property {boolean} allEngagementTied
 * @property {number|null} engagementSpreadPp
 * @property {string[]} ageAndSampleWarnings
 * @property {string|null} historyComparisonNote
 * @property {AnswerDiagnosis[]} perAnswer
 * @property {{best: RoleCard|null, benchmark: RoleCard|null, worst: RoleCard|null, topOpportunity: RoleCard|null}} roles
 * @property {ActionItem[]} actions
 * @property {number} totalCandidateActions
 */

/**
 * @typedef {Object} AnswerDelta
 * @property {string} title
 * @property {string} publishedDateStr
 * @property {string} prevAsOfDisplay
 * @property {number} prevAsOfUtcMs
 * @property {number} viewsDelta
 * @property {number} upvotesDelta
 * @property {number} collectsDelta
 * @property {number} commentsDelta
 * @property {number|null} incrementalEngagementRate
 * @property {boolean} hasAnomaly
 */

/**
 * @typedef {Object} AiRewriteSuggestion
 * @property {string} targetTitle
 * @property {string} diagnosis
 * @property {string} concreteEdit
 */

/**
 * @typedef {Object} AiVerificationReport
 * @property {boolean} hasUnverified
 * @property {number} unverifiedCount
 * @property {string[]} unverifiedTokens
 * @property {boolean} [hasUnverifiedSources]
 * @property {number} [unverifiedSourceCount]
 * @property {string[]} [unverifiedSources]
 * @property {boolean} [missingTotals]
 */

/**
 * @typedef {Object} AiDiagnosisResult
 * @property {'sample_pregenerated'|'live_byok'} mode
 * @property {string} providerId
 * @property {string} providerName
 * @property {string} model
 * @property {number} generatedAtUtcMs
 * @property {string} disclaimer
 * @property {string} overallInsight
 * @property {string[]} commentReinterpretation
 * @property {AiRewriteSuggestion[]} rewriteSuggestions
 * @property {AiVerificationReport} verification
 * @property {string|null} [fallbackNotice]
 */

/**
 * @typedef {'preflight_passed'|'unverified'} BrowserCorsStatus
 */

/**
 * @typedef {Object} CustomAiProvider
 * @property {string} id
 * @property {string} name
 * @property {string} host
 * @property {string} baseUrl
 * @property {string} defaultModel
 * @property {'unverified'} browserCorsStatus
 * @property {true} isCustom
 */

/**
 * @typedef {Object} ProviderConnectivityResult
 * @property {boolean} ok
 * @property {'models'|'chat_fallback'|'none'} method
 * @property {number} latencyMs
 * @property {number} testedAtUtcMs
 * @property {string|null} errorCode
 * @property {string} message
 */

/**
 * @typedef {Object} Settings
 * @property {number} ageThresholdDays
 * @property {number} smallSampleThreshold
 * @property {boolean} maskMentionHandles
 * @property {string} aiProviderId
 * @property {string} aiModel
 * @property {boolean} rememberApiKey
 * @property {CustomAiProvider[]} [customProviders]
 * @property {Record<string, ProviderConnectivityResult>} [connectivityResults]
 * @property {Record<string, string>} [providerModels]
 */

/**
 * @typedef {Object} ReportModel
 * @property {{reviewId:string, createdAtUtcMs:number, asOfUtcMs:number, asOfDisplay:string, engineVersion:string, isSample:boolean, itemCount:number, earliestDate:string|null, latestDate:string|null, spanDays:number|null, ageThresholdDays:number, smallSampleThreshold:number, platform: Platform}} meta
 * @property {{headline:string, disclaimer:string, sampleNotice:string|null, historyComparisonNote:string|null, weightedEngagementRate:string, medianEngagementRate:string, engagementSpreadPp:string|null}} summary
 * @property {Array<{blockIndex:number, title:string, publishedRaw:string, ageDays:number|null, ageText:string, views:number, upvotes:number, collects:number, comments:number, endorseLikes:number|null, shares:number|null, categoryTag:string|null, categoryReferenceNote?:string|null, upvoteRate:string, collectRate:string, commentRate:string, engagementRate:string, collectUpvoteRatio:string, isSmallSample:boolean, isImmature:boolean, rank:number}>} overviewRows
 * @property {{views:number, upvotes:number, collects:number, comments:number, interactions:number, endorseLikes:number, shares:number, hasEndorseLikes:boolean, hasShares:boolean, weightedEngagementRate:string}} totals
 * @property {string[]} formulasNote
 * @property {boolean} canRank
 * @property {Array<{rank:number, title:string, engagementRate:string, medianRatioText:string, views:number, collectUpvoteRatio:string, tags:string[]}>} rankingItems
 * @property {string[]} ageAndSampleWarnings
 * @property {{allEngagementTied:boolean, tiedNote:string|null, best:RoleCard|null, benchmark:RoleCard|null, worst:RoleCard|null, topOpportunity:RoleCard|null}} roles
 * @property {string[]} [specialNotes] 小红书特殊情形说明（知乎为空）
 * @property {{disclaimer:string, items:Array<{title:string, total:number, counts:Record<CommentCategory, number>, comments:ClassifiedComment[], questionCount?:number, questionTotal?:number}>}} commentInsights
 * @property {Array<ActionItem|XhsActionItem>} actions
 * @property {AnswerDelta[]} crossPeriodDeltas
 * @property {string} nextTemplate
 * @property {AiDiagnosisResult|null} aiSection
 */

/**
 * @typedef {Object} ReviewRecord
 * @property {string} id
 * @property {number} createdAtUtcMs
 * @property {number} asOfUtcMs
 * @property {string} engineVersion
 * @property {Settings} settingsSnapshot
 * @property {boolean} isSample
 * @property {string} rawInputText
 * @property {ParsedAnswer[]} answers
 * @property {ReportModel} reportModel
 * @property {AiDiagnosisResult|null} aiDiagnosis
 */

/**
 * @typedef {Object} AnswerTimelineEntry
 * @property {string} reviewId
 * @property {number} asOfUtcMs
 * @property {string} asOfDisplay
 * @property {number} views
 * @property {number} upvotes
 * @property {number} collects
 * @property {number} comments
 * @property {number|null} engagementRate
 * @property {number|null} upvoteRate
 * @property {number|null} collectRate
 * @property {number|null} commentRate
 */

/**
 * @typedef {Object} AnswerIndexRecord
 * @property {string} answerKey
 * @property {string} normTitle
 * @property {string} title
 * @property {string} publishedDateStr
 * @property {string|null} categoryTag
 * @property {number} lastUpdatedUtcMs
 * @property {AnswerTimelineEntry[]} timeline
 */

export const ENGINE_VERSION = '1.0.0';
