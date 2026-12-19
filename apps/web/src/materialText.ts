import { MaterialInput } from '@aide/contracts'

export function materialTextError(text: FormDataEntryValue | null) {
  if (typeof text !== 'string' || !text) return '请填写资料正文'
  return MaterialInput.shape.text.safeParse(text).success ? null : '资料正文过长，请分段保存'
}
