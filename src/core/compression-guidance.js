/**
 * 阶段压缩门禁的对外说明。
 * 确认标志只代表调用方声明；OpenCode 上的真实压缩由插件见证完成事件。
 */

export const STAGE_COMPACTION_TOOL = 'loom_compact_closed_stage';

export const COMPRESSION_GATE_HINT =
  `已写入阶段 handoff 后，调用宿主原生压缩。OpenCode 请调用 ${STAGE_COMPACTION_TOOL} 并立刻结束本回合；插件只在 session.compaction.ended 之后推进，工具返回不等于已压缩，不要在同一回合把 compression_confirmed 设为真。其他宿主先调用 compress，再以 compression_confirmed=true 调用 loom_advance_pipeline，或用 CLI --compression-confirmed。`;
