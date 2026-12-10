import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { onMount } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { DialogUsageExceeded } from "./usage-exceeded"

function FreeLimitStory(props: { signIn?: boolean }) {
  const dialog = useDialog()
  const language = useLanguage()

  const open = () =>
    void dialog.show(() => (
      <DialogUsageExceeded
        title={language.t("dialog.usageExceeded.freeTier.title")}
        description={language.t("dialog.usageExceeded.freeTier.description")}
        actionLabel={language.t("dialog.usageExceeded.freeTier.actionLabel")}
        alternate={
          props.signIn
            ? { label: language.t("dialog.usageExceeded.freeTier.signIn"), run: () => dialog.close() }
            : undefined
        }
      />
    ))

  onMount(open)

  return (
    <Button variant="neutral" onClick={open}>
      Open free limit dialog
    </Button>
  )
}

export default {
  title: "App/Dialogs/Free usage limit",
  id: "app-dialog-free-usage-limit",
}

export const WithSignIn = { render: () => <FreeLimitStory signIn /> }

export const SubscribeOnly = { render: () => <FreeLimitStory /> }
