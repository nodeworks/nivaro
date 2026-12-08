import { createNivaro } from '@nivaro/sdk'
import { InboundMailView, NivaroProvider } from '@nivaro/shared'
import { useNavigate } from 'react-router'

const sharedClient = createNivaro(typeof window !== 'undefined' ? window.location.origin : '', {
  timeoutMs: 60_000
})

/**
 * Delivery → Inbound (admin, migration 608): replies, bounce reports and automatic replies to the
 * app's emails, the addresses that bounce, and the switch. Hosts the shared view.
 */
export default function InboundMail() {
  const navigate = useNavigate()
  return (
    <NivaroProvider client={sharedClient}>
      <InboundMailView
        linkTo={(path) => path}
        onOpenMailLog={(id) => navigate(`/delivery?id=${id}`)}
      />
    </NivaroProvider>
  )
}
