---
name: loom-using-git-worktrees
description: >
  Create an isolated git worktree under the project's .worktree/ before coding begins. Verifies baseline tests pass.
  Use when: starting implementation work that should be isolated from the current branch or workspace.
when_to_use: Create or verify an isolated branch/worktree before implementation begins.
argument-hint: <spec_dir or branch name>
user-invocable: true
---

# Git 工作树隔离

## 核心原则

**检测现有隔离 → 只在当前项目的 `.worktree/` 下创建。禁止使用会落到项目外的宿主工作区工具。**

## Step 0：检测是否已在隔离环境

在创建任何东西之前，先检查当前是否已在 worktree 中：

```bash
# 检测 worktree
git rev-parse --git-dir
git rev-parse --git-common-dir

# 如果 GIT_DIR != GIT_COMMON，已在 worktree 中
# 检测 submodule
git rev-parse --show-superproject-working-tree
```

**如果已在隔离环境中：** 跳过创建，直接使用当前环境。

## 执行流程

### Step 1：检查当前状态

```bash
git status
```

- [ ] 确认当前在正确的分支（通常为主分支）
- [ ] 确认没有未提交的变更
- [ ] 确认有实现计划（`specs/<date+feature>/plan.md` 和 `specs/<date+feature>/tasks/` 目录）

### Step 2：创建隔离工作空间

在**主工作区根目录**用 git 创建，路径必须是项目内的 `.worktree/`：

```bash
git rev-parse --show-toplevel
git worktree add .worktree/<date>-<feature-name> -b feature/<date>-<feature-name>
```

结果目录是 `<项目根>/.worktree/<date>-<feature-name>`。命令要在主工作区执行，不要在已有 worktree 里再创建。

**目录安全：** 创建前确认 `.worktree/` 已在 `.gitignore` 中。没有则先补上，避免把工作区提交进仓库。

**禁止**使用宿主原生工作区工具来创建，包括 OpenCode 的 `worktree_create`、其他平台的 `WorktreeCreate`，以及用户临时目录或服务数据目录。这些工具的默认落点不在项目 `.worktree/` 下。创建之后如果要把当前会话切进新工作区，只移动会话目录，不要再调用会另建工作区的工具。

分支命名规范：

```
feature/<date>-<feature-name>
```

示例：

- `feature/2026-04-26-passport-list`
- `feature/2026-04-26-user-auth`

### Step 3：安装依赖并验证基线

自动检测项目类型并安装依赖，然后运行测试确保干净起点。

```bash
<读取 constitution.md 中的 TEST_CMD 并执行>
```

- [ ] 依赖安装成功
- [ ] 所有测试通过
- [ ] 没有失败的测试

**如果基线测试失败：** 停止，报告问题，等用户确认是否继续。

### Step 4：确认分支状态

```bash
git branch --show-current
```

确认分支已创建并切换成功。

## 分支命名规则

<!-- loom:generate:rule:git-branch-naming -->
**Git 分支命名规范**

分支命名格式：`feature/<date>-<feature-name>`（如 `feature/2025-01-15-user-auth`）

其他前缀：`fix/<date>-<name>`、`refactor/<date>-<name>`、`docs/<date>-<name>`
<!-- /loom:generate:rule:git-branch-naming -->

## 约束

- 禁止在主分支直接开发
- 每个功能使用独立分支
- 分支名使用小写字母和连字符
- 分支名应简洁明了
<!-- loom:generate:rule:no-main-branch -->
**禁止在主分支实现**

没有明确用户同意，永远不要在 main/master 分支上开始实现。
<!-- /loom:generate:rule:no-main-branch -->
- **禁止创建嵌套 worktree**（worktree 中再建 worktree）
- **只清理自己创建、且位于当前项目 `.worktree/` 下的 worktree**
- 目录创建前必须确认 `.gitignore` 规则

## 完成条件

分支创建并验证测试基线。
