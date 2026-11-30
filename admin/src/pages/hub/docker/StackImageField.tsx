import { ErrorNotice } from '@nivaro/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Pencil } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { hubError } from '../hub-api'
import { Field, ghostButton } from '../hub-parts'
import { setStackImage } from './registries-api'
import { stackKeys } from './stack-api'

/**
 * Which image the stack runs (Hub agent 0.2.8): the Hub image, or a private repository on the
 * driver's list (Private registries on the driver). Saved on its own; nothing deploys until the
 * next promotion, which reads the version's digest from that registry.
 */
export function StackImageField({
  envId,
  idPrefix,
  current
}: {
  envId: number
  idPrefix: string
  current: string | null
}) {
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(current ?? '')
  const save = useMutation({
    mutationFn: (repo: string | null) => setStackImage(envId, repo),
    onSuccess: (_r, repo) => {
      toast.success(repo ? 'The stack runs a private image now' : 'The stack runs the Hub image', {
        description: 'From the next promotion of this environment.'
      })
      void qc.invalidateQueries({ queryKey: stackKeys.settings(envId) })
      setEditing(false)
    }
  })
  const id = `${idPrefix}-image`
  if (!editing)
    return (
      <div className='flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-slate-200 bg-white px-3 py-2 dark:border-border dark:bg-card'>
        <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>Image</span>
        <span className='min-w-0 break-all font-mono text-[12.5px] text-slate-900 dark:text-foreground'>
          {current ?? 'The Hub image'}
        </span>
        <button
          type='button'
          className={ghostButton}
          onClick={() => {
            setValue(current ?? '')
            setEditing(true)
          }}
        >
          <Pencil className='h-3.5 w-3.5' aria-hidden /> Change
        </button>
      </div>
    )
  const repo = value.trim().toLowerCase()
  return (
    <div className='space-y-2 rounded-md border border-slate-200 bg-white px-3 py-2.5 dark:border-border dark:bg-card'>
      <Field
        id={id}
        label='Image repository'
        hint='A repository on this driver’s list of private registries, such as registry.example.com/group/app. Leave empty for the Hub image. The next promotion reads the version’s digest there.'
      >
        <Input
          id={id}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder='registry.example.com/group/app'
          spellCheck={false}
          className='h-8 font-mono text-[13px]'
        />
      </Field>
      {save.error != null && (
        <ErrorNotice description={hubError(save.error, 'Could not change the image')} />
      )}
      <div className='flex gap-2'>
        <Button
          size='sm'
          className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          disabled={save.isPending || repo === (current ?? '')}
          onClick={() => save.mutate(repo || null)}
        >
          {save.isPending ? 'Saving…' : 'Save image'}
        </Button>
        <Button size='sm' variant='ghost' className='h-8' onClick={() => setEditing(false)}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
