import {
  estimateOf,
  lineOf,
  type PriceLookupAnswer,
  priceLookup,
  unknownEstimate
} from '../pricing/index.js'
import type {
  BundledPriceTable,
  CostEstimate,
  CostLine,
  DesiredResource,
  Observed,
  PriceAnswer,
  ProviderContext
} from '../types.js'

/**
 * Azure deploy-location estimates (Hub program 2, idea #11): a Linux VM's hours plus its OS disk's
 * Standard SSD tier, a Standard static public IP, and an Azure Database for PostgreSQL flexible
 * server's compute and storage. Prices come from the Azure Retail Prices API (prices.azure.com,
 * public, no sign-in, USD pay-as-you-go list prices) through the adapter's `priceApi`, with the
 * dated table below as the fallback. A size neither knows is an unknown price, which never
 * auto-approves. Not counted: reserved instances, savings plans, hybrid benefit, data out,
 * backups beyond the free allowance, tax (the engine's lines).
 *
 * Price keys: `vm:<ARM size>` (one hour, Linux), `disk:<tier>` (one month, e.g. `disk:E6`),
 * `pip:standard` (one hour), `pg:<sku>` (one hour, e.g. `pg:Standard_B1ms`), `pg:storage` (one
 * GB-month).
 */

export const AZURE_INFRA_PRICES_AS_OF = '2026-11-30'
const HOURS_PER_MONTH = 730

/** Approximate US East list prices, from the Azure pricing pages on the date above. */
export const AZURE_INFRA_BUNDLED: BundledPriceTable['items'] = {
  'vm:Standard_B1s': { unit: 'hour', unitCents: 1.04, label: 'Virtual machine B1s' },
  'vm:Standard_B1ms': { unit: 'hour', unitCents: 2.07, label: 'Virtual machine B1ms' },
  'vm:Standard_B2s': { unit: 'hour', unitCents: 4.16, label: 'Virtual machine B2s' },
  'vm:Standard_B2ms': { unit: 'hour', unitCents: 8.32, label: 'Virtual machine B2ms' },
  'vm:Standard_B4ms': { unit: 'hour', unitCents: 16.6, label: 'Virtual machine B4ms' },
  'vm:Standard_D2s_v5': { unit: 'hour', unitCents: 9.6, label: 'Virtual machine D2s v5' },
  'vm:Standard_D4s_v5': { unit: 'hour', unitCents: 19.2, label: 'Virtual machine D4s v5' },
  'vm:Standard_D2ps_v5': { unit: 'hour', unitCents: 7.7, label: 'Virtual machine D2ps v5' },
  'disk:E4': { unit: 'month', unitCents: 240, label: 'Standard SSD E4 (32 GiB)' },
  'disk:E6': { unit: 'month', unitCents: 480, label: 'Standard SSD E6 (64 GiB)' },
  'disk:E10': { unit: 'month', unitCents: 960, label: 'Standard SSD E10 (128 GiB)' },
  'disk:E15': { unit: 'month', unitCents: 1920, label: 'Standard SSD E15 (256 GiB)' },
  'disk:E20': { unit: 'month', unitCents: 3840, label: 'Standard SSD E20 (512 GiB)' },
  'disk:E30': { unit: 'month', unitCents: 7680, label: 'Standard SSD E30 (1 TiB)' },
  'pip:standard': { unit: 'hour', unitCents: 0.5, label: 'Standard static public IP' },
  'pg:Standard_B1ms': { unit: 'hour', unitCents: 1.7, label: 'PostgreSQL B1ms' },
  'pg:Standard_B2s': { unit: 'hour', unitCents: 6.8, label: 'PostgreSQL B2s' },
  'pg:Standard_D2ds_v5': { unit: 'hour', unitCents: 17.8, label: 'PostgreSQL D2ds v5' },
  'pg:storage': { unit: 'GB-month', unitCents: 11.5, label: 'PostgreSQL storage' }
}

/** Standard SSD tiers, smallest first: the OS disk bills as the first tier it fits in. */
export const DISK_TIERS: ReadonlyArray<{ tier: string; gb: number }> = [
  { tier: 'E4', gb: 32 },
  { tier: 'E6', gb: 64 },
  { tier: 'E10', gb: 128 },
  { tier: 'E15', gb: 256 },
  { tier: 'E20', gb: 512 },
  { tier: 'E30', gb: 1024 },
  { tier: 'E40', gb: 2048 }
]

export function diskTierFor(gb: number): string | null {
  return DISK_TIERS.find((t) => gb <= t.gb)?.tier ?? null
}

const SIZE_RE = /^Standard_[A-Za-z0-9_]{2,40}$/
const REGION_RE = /^[a-z0-9]{2,40}$/
const TIER_RE = /^E\d{1,2}$/

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

interface RetailItem {
  retailPrice?: number
  unitOfMeasure?: string
  meterName?: string
  skuName?: string
  productName?: string
  armSkuName?: string
  effectiveStartDate?: string
  currencyCode?: string
  type?: string
}

async function retailItems(ctx: ProviderContext, filter: string): Promise<RetailItem[]> {
  const url = `https://prices.azure.com/api/retail/prices?api-version=2023-01-01-preview&$filter=${encodeURIComponent(filter)}`
  const res = await ctx.fetch(url, { method: 'GET', headers: { accept: 'application/json' } })
  if (!res.ok) return []
  const body: any = await res.json().catch(() => null)
  return Array.isArray(body?.Items) ? (body.Items as RetailItem[]) : []
}

const answer = (item: RetailItem, unit: string): PriceAnswer => ({
  unitCents: (num(item.retailPrice) as number) * 100,
  unit,
  currency: item.currencyCode ?? 'USD',
  asOf: typeof item.effectiveStartDate === 'string' ? item.effectiveStartDate.slice(0, 10) : null
})

const linuxOnDemand = (i: RetailItem) =>
  i.type === 'Consumption' &&
  !/windows/i.test(String(i.productName)) &&
  !/spot|low priority/i.test(`${i.skuName ?? ''} ${i.meterName ?? ''}`) &&
  /hour/i.test(String(i.unitOfMeasure)) &&
  num(i.retailPrice) != null

/** The Retail Prices API for the infra keys above; null = not found (the caller falls back). */
export async function azureInfraPriceApi(
  ctx: ProviderContext,
  skuKey: string,
  region: string
): Promise<PriceAnswer | null> {
  const reg = region.toLowerCase()
  if (!REGION_RE.test(reg)) return null
  const [kind, name] = skuKey.split(':')
  const at = `armRegionName eq '${reg}' and priceType eq 'Consumption'`
  if (kind === 'vm') {
    if (!SIZE_RE.test(name ?? '')) return null
    const items = await retailItems(
      ctx,
      `serviceName eq 'Virtual Machines' and ${at} and armSkuName eq '${name}'`
    )
    const item = items.find(linuxOnDemand)
    return item ? answer(item, 'hour') : null
  }
  if (kind === 'disk') {
    if (!TIER_RE.test(name ?? '')) return null
    const items = await retailItems(
      ctx,
      `serviceName eq 'Storage' and ${at} and meterName eq '${name} LRS Disk'`
    )
    const item = items.find((i) => /month/i.test(String(i.unitOfMeasure)) && num(i.retailPrice))
    return item ? answer(item, 'month') : null
  }
  if (kind === 'pip' && name === 'standard') {
    const items = await retailItems(
      ctx,
      `serviceName eq 'Virtual Network' and ${at} and meterName eq 'Standard IPv4 Static Public IP'`
    )
    const item = items.find((i) => /hour/i.test(String(i.unitOfMeasure)) && num(i.retailPrice))
    return item ? answer(item, 'hour') : null
  }
  if (kind === 'pg') {
    if (name === 'storage') {
      const items = await retailItems(
        ctx,
        `serviceName eq 'Azure Database for PostgreSQL' and ${at} and meterName eq 'Storage Data Stored' and contains(productName, 'Flexible Server')`
      )
      const item = items.find((i) => /month/i.test(String(i.unitOfMeasure)) && num(i.retailPrice))
      return item ? answer(item, 'GB-month') : null
    }
    if (!SIZE_RE.test(name ?? '')) return null
    // `Standard_B1ms` is meter `B1MS`; a D-series `Standard_D2ds_v5` is `2 vCore` of `Ddsv5`.
    const short = (name as string).replace(/^Standard_/, '').toUpperCase()
    const items = await retailItems(
      ctx,
      `serviceName eq 'Azure Database for PostgreSQL' and ${at} and contains(productName, 'Flexible Server') and skuName eq '${short}'`
    )
    const item = items.find((i) => /hour/i.test(String(i.unitOfMeasure)) && num(i.retailPrice))
    return item ? answer(item, 'hour') : null
  }
  return null
}

const regionOf = (desired: DesiredResource | null, observed: Observed | null): string | null => {
  const r = desired?.fields.location ?? observed?.fields.location
  return typeof r === 'string' && r ? r.toLowerCase().replace(/\s+/g, '') : null
}

const fieldsOf = (desired: DesiredResource | null, observed: Observed | null) => ({
  ...(observed?.fields ?? {}),
  ...(desired?.fields ?? {})
})

const noteOf = (region: string, prices: PriceLookupAnswer[]) =>
  `List price in ${region}, pay-as-you-go${prices.some((p) => p.source === 'bundled') ? ' (part from the Hub’s dated table: the price API could not be read)' : ''}; data out and reservations are not counted.`

/** A Linux VM: its hours, plus its OS disk's Standard SSD tier. */
export async function vmEstimate(
  ctx: ProviderContext,
  desired: DesiredResource | null,
  observed: Observed | null
): Promise<CostEstimate> {
  try {
    const f = fieldsOf(desired, observed)
    const region = regionOf(desired, observed)
    const size = typeof f.size === 'string' ? f.size : ''
    if (!region || !SIZE_RE.test(size))
      return unknownEstimate('The size or region could not be read.')
    const vm = await priceLookup(ctx, 'azure', `vm:${size}`, region)
    if (!vm) return unknownEstimate(`No Azure price was found for ${size} in ${region}.`)
    const lines: CostLine[] = [
      lineOf(`Virtual machine ${size}`, HOURS_PER_MONTH, 'hour', vm.unitCents, 'price_list')
    ]
    const prices = [vm]
    const gb = num(f.os_disk_gb)
    const tier = gb && gb > 0 ? diskTierFor(gb) : null
    if (tier) {
      const disk = await priceLookup(ctx, 'azure', `disk:${tier}`, region)
      if (!disk) return unknownEstimate(`No Azure price was found for a ${tier} disk.`)
      lines.push(lineOf(`OS disk ${tier} (Standard SSD)`, 1, 'month', disk.unitCents, 'price_list'))
      prices.push(disk)
    }
    return estimateOf({
      basis: 'price_list',
      confidence: 'list_price',
      lines,
      priceAsOf: vm.asOf ?? AZURE_INFRA_PRICES_AS_OF,
      note: noteOf(region, prices)
    })
  } catch {
    return unknownEstimate('The price could not be worked out.')
  }
}

/** A Standard static public IPv4 address. */
export async function publicIpEstimate(
  ctx: ProviderContext,
  desired: DesiredResource | null,
  observed: Observed | null
): Promise<CostEstimate> {
  try {
    const region = regionOf(desired, observed)
    if (!region) return unknownEstimate('The region could not be read.')
    const p = await priceLookup(ctx, 'azure', 'pip:standard', region)
    if (!p) return unknownEstimate('No Azure price was found for a public IP.')
    return estimateOf({
      basis: 'price_list',
      confidence: 'list_price',
      lines: [
        lineOf('Standard static public IP', HOURS_PER_MONTH, 'hour', p.unitCents, 'price_list')
      ],
      priceAsOf: p.asOf ?? AZURE_INFRA_PRICES_AS_OF,
      note: noteOf(region, [p])
    })
  } catch {
    return unknownEstimate('The price could not be worked out.')
  }
}

/** A PostgreSQL flexible server: compute hours plus allocated storage. */
export async function postgresEstimate(
  ctx: ProviderContext,
  desired: DesiredResource | null,
  observed: Observed | null
): Promise<CostEstimate> {
  try {
    const f = fieldsOf(desired, observed)
    const region = regionOf(desired, observed)
    const sku = typeof f.sku_name === 'string' ? f.sku_name : ''
    if (!region || !SIZE_RE.test(sku))
      return unknownEstimate('The size or region could not be read.')
    const compute = await priceLookup(ctx, 'azure', `pg:${sku}`, region)
    if (!compute) return unknownEstimate(`No Azure price was found for PostgreSQL ${sku}.`)
    const lines: CostLine[] = [
      lineOf(`PostgreSQL ${sku}`, HOURS_PER_MONTH, 'hour', compute.unitCents, 'price_list')
    ]
    const prices = [compute]
    const gb = num(f.storage_gb)
    if (gb && gb > 0) {
      const storage = await priceLookup(ctx, 'azure', 'pg:storage', region)
      if (!storage) return unknownEstimate('No Azure price was found for PostgreSQL storage.')
      lines.push(lineOf('PostgreSQL storage', gb, 'GB-month', storage.unitCents, 'price_list'))
      prices.push(storage)
    }
    return estimateOf({
      basis: 'price_list',
      confidence: 'list_price',
      lines,
      priceAsOf: compute.asOf ?? AZURE_INFRA_PRICES_AS_OF,
      note: noteOf(region, prices)
    })
  } catch {
    return unknownEstimate('The price could not be worked out.')
  }
}
