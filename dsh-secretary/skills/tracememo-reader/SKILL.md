---
name: tracememo-reader
description: 用于在 Harness 查看已绑定联系人的最近微信聊天、核对原话或为聊天分析和回复建议取证。
metadata:
  upstream: https://github.com/Wxw-Gu/TraceMemo/blob/main/docs/agent/reader-skill.md
  upstream-version: "1.4.0"
---

# TraceMemo 微信记录读取

这是基于 TraceMemo 官方 Reader Skill 的 Harness 单联系人只读适配。联系人的微信会话在创建助理时已经绑定，读取工具会核验返回消息的会话归属。

1. 确认用户想了解的是本助理绑定的联系人。遇到另一位联系人或身份有歧义时，请协调员安排对应助理。
2. 调用 `mcp__secretary__recent_wechat_chat` 获取本机 TraceMemo 已同步的记录。按问题取必要条数。工具默认 30 条，最多 50 条，覆盖最近 90 天。读取仅通过这个绑定会话的工具进行。
3. 核对消息日期和说话人。结果按时间顺序返回，`isSender: true` 表示用户发出的消息，`false` 表示对方。
4. 查最近的视频，用 `media_kind: "video"`。它同时查原生视频和以 MP4、MOV、M4V 文件发送的视频。如果结果带 `fileScanLimit`，对文件附件的结论限于最近检查的条数。只核对消息数量或时间时，用 `include_images: false`。
5. 每条消息的 `imageIndex` 对应本次工具结果里从 1 数起的图片。按 `visualDescription` 标注的顺序看动表情和视频。描述视频时指出看到的具体时间点，动作判断限于抽取的画面。“有音轨”只说明文件含声音；视频中的对白需要单独的转写或用户提供的内容才能引用。
6. 一次最多附上三份画面，其中最多一段视频。若目标消息尚未附图，取它的 `mediaRef` 作为 `media_ref` 单独读取。原有照片和表情的 `photo_ref` 仍可使用。`video_source_missing` 表示本机没有找到匹配的视频，`video_source_unverified` 表示文件归属无法核实。若返回 `video_source_platform_unsupported`，说明本机没有可核验的历史视频来源，不能从封面或文字推测视频内容。读不到时说明具体是哪条，继续使用其他可读消息。
7. 普通读取会自动补全本次消息里的微信语音转写。只找最近的语音时用 `media_kind: "voice"`。工具复用已有文字，其余交给 TraceMemo 本机识别。以每条语音自己的 `voiceTranscript` 和说话人为准，引用时标明是语音转写。语气和背景声音无法从转写中核实。
8. 目标语音返回 `voiceTranscriptCode: "still_processing"` 时，使用它的 `mediaRef` 单独读取一次，让后台转写有时间完成。仍在处理就说明状态。遇到 `busy` 表示队列繁忙，`voice_model_not_ready` 表示本机模型未就绪，`failed` 表示本条识别失败。照常使用同批其他可读消息；语音的占位文字不可当作对白。只查时间、说话人或现有记录时，传 `transcribe_voice: false` 即可跳过新识别。
9. 回答怎么回、关系进展或其他人际判断时，结合返回的当次材料，按已配置的回复指南核对本轮资料并给出建议。
