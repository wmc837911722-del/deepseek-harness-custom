import { rustCall } from './rust-core.mjs';

export const weixinAnswerText = answer => rustCall('im.answer', { answer });
export const dispatchReceiptOnly = (text, recipients) => rustCall('im.receipt', { text, recipients });
