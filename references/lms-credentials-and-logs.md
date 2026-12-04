# 凭据、日志与运行态：格式、边界、排错

这份文档只讲"数据落在哪"——凭据文件、上传日志、manifest 与问询记忆，以及打包时排除什么。
流程本身见 `SKILL.md`，题面见 `ask-user-checklist.md`。

## 1. 三类落盘物（都不进分享包）

| 位置 | 内容 | 是否含个人信息 | gitignore | pack 排除 |
|---|---|---|---|---|
| `<skill>/profile.json` | 署名、课程条目、输出目录、解释器、水印偏好 | 是（学号/姓名） | 是 | 是 |
| `<skill>/lms-credentials.json` | LMS 账号密码（按条目 key） | 是（凭据） | 是 | 是 |
| `<skill>/runs/<course>/` | `manifest`（audit/PDF/交付/提交）与 `last_asks.json` | 否（路径与状态） | 是 | 是 |
| `<skill>/logs/upload.jsonl` | 上传元数据（只记文件名，不记凭据） | 否 | 是 | 是 |

`profile.json` 里**没有**账号密码，只有引用：

```json
{
  "courses": {
    "大数据实验": {
      "lms": {
        "base": "http://10.30.0.135",
        "cred_file": "lms-credentials.json",
        "course_id": "207"
      }
    }
  }
}
```

所以"把 profile.json 发给同学"不再等于"把 LMS 账号送人"；凭据文件单独存在，权限收紧（POSIX 下 600）。

## 2. 凭据文件格式

```json
{
  "courses": {
    "大数据实验": {"username": "2024xxxx", "password": "..."},
    "另一门课": {"username": "...", "password": "..."}
  }
}
```

- 路径优先级：`init --lms-pass` 写入时的 `$NBKIT_CRED_FILE` > 默认 `<skill>/lms-credentials.json`。
  换机器/多档案并行时用环境变量指向别处。
- 读写都走 `scripts/lms_client.py`：`load_credentials(course)` / `save_credentials(course, user, pwd)`。
  `save_credentials` 写完会**回读校验**，不一致直接报错，不会让你拿旧凭据继续跑。
- 只有"要爬取/要上传"时才校验凭据；`build / run / audit / pdf / deliver` 不需要 LMS 账号。

### 迁移旧档案（明文 → 引用）

旧版本的 `profile.json` 里可能还留着 `lms.username / lms.password`：

```bash
python scripts/nbkit.py migrate-credentials
```

行为：

1. 把有成对账号密码的条目写进凭据文件，并回读校验；
2. 全部成功后才从档案里删掉明文，改成 `lms.cred_file` 引用；
3. 只有账号或只有密码的条目**跳过**（搬过去等于谎报"已登记"），提示补全；
4. 幂等：再跑一次什么都不改；
5. **不打印凭据、不留明文备份**。

`doctor` 会主动提示"发现 N 个条目仍把账号明文放在档案里"。

## 3. 上传日志（`logs/upload.jsonl`）

目的：事后能回答"什么时候、往哪个作业、交了哪些文件、有没有提交成功"，但**不制造第二份凭据**。

- 四类事件：`dryrun`（只出计划）/ `refuse`（被拒：非在线上传作业、已有提交、扩展名全被过滤）/
  `submit`（已发出提交）/ `verify`（回读结果）。
- 字段白名单：`course / exp / url / title / files / mode / has_submission / reason /
  workflow_state / submitted_at / attempt / attachments`。
- `files` 只记**文件名**（不记完整路径）；`url` 会去掉 `user:pass@` 后再写。
- **绝不写**：账号、密码、cookie、CSRF token、Authorization 头。
- 轮转：超过 512KB 或 500 行滚一份 `upload.jsonl.1`，只留一代。
- 清理：`python scripts/nbkit.py clean --logs`（`--all` 连整个 `logs/` 目录一起清）。

事实源仍然是 LMS：日志只作本地旁证，提交是否成功以 `/api/v1/.../submissions/self` 回读为准。

## 4. 运行态：manifest 与问询记忆

`runs/<course>/<exp>.json`：

```json
{
  "course": "大数据实验",
  "exp": "实验四-逻辑回归",
  "audit": {"passed": true, "source": "...draft.ipynb",
            "source_sha256": "…", "cells": 37, "images": 2, "at": "2026-12-04T20:10:00"},
  "pdf": {"path": "...pdf", "pages": 12, "size": 480000, "sha256": "…", "checked": true},
  "delivered": {"path": "...ipynb", "at": "..."},
  "upload_url": "http://lms/courses/207/assignments/2311",
  "submitted": {"workflow_state": "submitted", "submitted_at": "...", "attempt": 1},
  "fixes": [{"at": "...", "note": "已自修复：内核缺 ipykernel，改用档案解释器"}]
}
```

- `audit` 的 `source_sha256` 是门禁核心：文件一旦改过，旧 PASS 自动失效（重跑 audit 才能继续）。
- `pdf.checked` 是人第一道门的落盘结果；重新出 PDF 会重置为 `false`。
- `fixes` 记录自主修复（`audit --record --fix "…"` 或 `gate set --fix "…"`），汇报时据此说明。
- `runs/<course>/last_asks.json` 存上次的"特殊要求 / 数据地址 / 上传地址"，**只用于预填**，
  不能当本次答案直接执行。

## 5. 子进程环境变量契约

`nbkit crawl` 调 `crawl_lms.py` 时通过环境变量传：

| 变量 | 含义 | 会不会进日志 |
|---|---|---|
| `LMS_BASE` | LMS 地址 | 是（日志里有 URL） |
| `LMS_USERNAME` / `LMS_PASSWORD` | 凭据（从凭据文件读） | **不会** |
| `LMS_COURSE_ID` | 批量爬取用课程号 | 不会 |

子进程只在自己的进程环境里拿到这些值，不落盘、不写进任何日志或 manifest。

## 6. 打包排除清单

`python scripts/nbkit.py pack` 生成分享 zip 时排除：

- 文件：`profile.json`、`lms-credentials.json`、`data.txt`、`*.pyc`、`*.zip`
- 目录：`output/`、`runs/`、`logs/`、`__pycache__/`、`.git/`

发给别人后，对方照 `SKILL.md` 的「部署」节装好，再问自己的初始化信息——**不要要别人的档案或凭据**。

## 7. 逃生口（谨慎）

`NBKIT_GATE=off` 会跳过 deliver / pdf / upload 的门禁校验，只用于迁移旧项目时补历史交付物。
它会打印警告，并且不写 manifest——下次正常流程仍会被拒。别把它写进脚本或 alias。
