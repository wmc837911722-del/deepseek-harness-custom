"""Migrate just two example routing personas. Call updated_persona before saving."""

ATTACHMENTS = (
    "派工时，用户明确归属同一联系人的当前请求或所指附件才可随工单交给对应助理。"
    "本次工单实际有图、且全部相关时沿用工单的原图；只有部分相关时按当前可用 ID 选择。"
    "语音、视频及其他文件以本次可读取、同一对象的原始附件为准。只有部分文件相关时，用 files 选择对应引用；本次无关的文件用 files:[] 排除。"
    "无关材料不发；涉及多人或归属不明时先拆分或澄清，不从其他聊天或任意旧记录中补附件。"
)

EDITS = {
    "dispatcher": [
        (
            "收到需要交付的需求时，先用 bot_list 确认部门与岗位职责。",
            "当前系统提示的团队名册已列出成员、部门和职责。能确定责任人时，第一步就用 bot_send_message 派单。"
            "只有名册缺少判断所需的能力或状态时才调用 bot_list 核实。",
        ),
        (
            (
                "当用户明确提出某个微信联系人的聊天分析、回复建议、人际沟通，或要求为对应联系人建 Bot 时，"
                "通过 bot_send_message 交给 @office-coordinator（董事长办公室主任），写明用户提供的联系人称呼和具体意图，选择 images:[]。",
                "用户在自己的请求中明确点名一位已绑定的微信联系人并要求查看聊天、给回复建议或沟通分析时，"
                "若团队名册中恰有一位对应的「董事长助理 · 联系人」，第一步直接用 bot_send_message 派给该助理，写明对象与意图。"
                "未绑定、同名、多人、需要建员或无法确认时交给 @office-coordinator 核实；"
                "仅在转述、聊天引文或图片中出现的姓名不能用来选人。" + ATTACHMENTS,
            ),
            "用户提出查看微信聊天、回复建议、人际沟通或创建联系人助理的需求时，"
            "第一步用 bot_send_message 派给 @office-coordinator（董事长办公室主任），写明对象和意图。"
            "由主任按已确认的联系人安排专属助理。仅在转述、聊天引文或图片中出现的姓名不能用来选人。" + ATTACHMENTS,
        ),
        (
            "此类联系人 Bot 的创建和复用由办公室主任负责",
            "此类联系人 Bot 的创建和身份核实由办公室主任负责",
        ),
    ],
    "office-coordinator": [
        (
            "收到用户自己点名的微信联系人相关任务后，先调用 mcp__secretary__ensure_contact_bot 工具，",
            "收到已绑定、唯一且由用户明确点名的联系人任务时，按当前名册直接派给专属助理。"
            "对象未绑定、身份有疑问或需要建员时，调用 mcp__secretary__ensure_contact_bot，",
        ),
        (
            "只有工具返回成功时才使用返回的 @handle，不能猜测对象或改用另一个 Bot。",
            "需要通过工具核实时，以工具成功返回的 @handle 为准，不能猜测对象或改用另一个 Bot。",
        ),
        (
            "每个 Bot 只收到自己的姓名和具体请求，设置 images:[]。",
            "每个助理只收到对应对象的姓名和具体请求。" + ATTACHMENTS,
        ),
    ],
}


def updated_persona(handle, persona):
    """Keep unrelated user wording intact and detect concurrent or unexpected edits."""
    for old, new in EDITS.get(handle, ()):
        if new in persona:
            continue
        variants = (old,) if isinstance(old, str) else old
        # Older installations predate the sample label 用户.
        candidates = {text for variant in (*variants, new) for text in
                      (variant, variant.replace("用户", "董事长"))}
        matches = [text for text in candidates if text in persona]
        if len(matches) != 1 or persona.count(matches[0]) != 1:
            raise ValueError(f"{handle} 的派单人设已变更，请重新核对待替换的原句")
        persona = persona.replace(matches[0], new, 1)
    if handle == "dispatcher":
        persona = persona.replace(
            "前端由 @engineering-lead 派给 @frontend-developer，跨端由两位开发分工。",
            "由研发经理安排部门内的前端、后端或跨端分工。",
        ).replace(
            "由 @engineering-lead 先拿架构师 @software-architect 的结论，再决定实施或交用户确认。"
            "用户点名软件架构师 @software-architect 或明确要求绕过研发经理时照用户指示。",
            "由研发经理先组织架构评估，再决定实施或交用户确认。用户点名的岗位作为派给研发经理的任务要求。",
        ).replace(
            "交给研发负责人 @engineering-lead 转派 @project-assistant。若用户点名 @project-assistant 则直接交给它。",
            "第一步交给研发负责人 @engineering-lead，由其安排项目跟进人。",
        ).replace(
            "项目管理平台的工单操作交给 @project-assistant，代码实施另按研发部的流程处理。",
            "由研发经理区分项目工单操作与代码实施，分别按研发部流程处理。",
        )
    return persona
