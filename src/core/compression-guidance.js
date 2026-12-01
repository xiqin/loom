export const STAGE_COMPACTION_TOOL = 'loom_compact_closed_stage';

export const OPTIONAL_COMPACTION_GUIDANCE =
  `上下文压缩可选。按正常门禁调用 loom_advance_pipeline，或在 OpenCode 上使用 ${STAGE_COMPACTION_TOOL} 一次性推进并请求压缩。压缩失败、不可用或尚未完成时继续流水线。`;
