import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// core.mail.edit_templates: what a holder (not an administrator) may save. A strict Liquid
// allowlist; addresses only to this app; where an address goes, only a literal in-app address or
// one of the app's own address variables. Constructs exactly as shipped stay trusted.

vi.mock('../../../db/index.js', () => ({ db: () => ({}) }))

const { externalReference, holderLiquidRefusal, outsideAddresses } = await import(
  '../../../routes/mail-templates.js'
)

const HOSTS = ['app.example.test']
const TEMPLATES = join(import.meta.dirname, '../../../../templates/mail')

/** The holder check without the render net: Liquid allowlist, then addresses. */
const refused = (body: string, shipped: string | null = null) =>
  holderLiquidRefusal(body, shipped) ??
  outsideAddresses(body, HOSTS)[0] ??
  externalReference(body, HOSTS)

describe('addresses a mail client would follow', () => {
  it.each([
    ['<img src="https://evil.example/p.png">'],
    ['<a href="&#104;ttps://evil.example">x</a>'],
    ['<a href="&#x68;ttps://evil.example">x</a>'],
    ['<a href="https&colon;//evil.example">x</a>'],
    ['<a href="https:\\\\evil.example">x</a>'],
    ['<a href="/\\evil.example">x</a>'],
    ['<a href=" https://evil.example">x</a>'],
    ['<a href="ht\ttps://evil.example">x</a>'],
    ['<a href="java\nscript:alert(1)">x</a>'],
    ['<a href="&amp;#104;ttps://evil.example">x</a>'],
    ['<a href="//evil.example/x">x</a>'],
    ['<a href="{{ subject }}">x</a>'],
    ['<a href="{{ latest_comment.url }}">x</a>'],
    ['<a href="{{ action_url }}?next=/x">x</a>'],
    ['<a href="{{ action_url | default: \'/x\' }}">x</a>'],
    ['<img srcset="/a.png 1x, https://evil.example/b.png 2x">'],
    ['<div style="background:url(&#104;ttps://evil.example/b.png)"></div>'],
    ['<meta http-equiv="refresh" content="0; url=https://evil.example">'],
    ['<p>See https://docs.example for help</p>'],
    ["{% if x == 'https://evil.example' %}{% endif %}"],
    ['{% comment %}//evil.example{% endcomment %}'],
    ['<p>data:text/html,hi</p>'],
    ['<a href="https:evil.example">x</a>'],
    ['<a href="http:/evil.example">x</a>'],
    ['<img src="https:evil.example/p.png">']
  ])('refuses %s', (html) => {
    expect(refused(html)).not.toBeNull()
  })

  it.each([
    ['<a href="{{ action_url }}">x</a>'],
    ['<a href="{{ decision.approve_url }}">x</a>'],
    ['<a href="/my-work">x</a>'],
    ['<a href="https://app.example.test/x?a=1&b=2">x</a>'],
    ['<a href="mailto:help@example.test">x</a>'],
    ['<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0" "http://www.w3.org/TR/xhtml1/DTD/x.dtd">'],
    ['<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml">']
  ])('allows %s', (html) => {
    expect(refused(html)).toBeNull()
  })
})

describe('the Liquid allowlist', () => {
  it.each([
    ["{% assign u = '/x' %}"],
    ['{% capture u %}/x{% endcapture %}'],
    ["{% liquid assign u = 'x' %}"],
    ["{{ 'ht' | append: 'tps' }}"],
    ['{{ subject | replace: "a", "b" }}'],
    ['{{ subject | raw }}'],
    ['{{ subject | url_encode }}'],
    ["{{ 'literal' }}"],
    ['{% for action_url in latest_comments %}{% endfor %}'],
    ['{% for row in rows %}{{ row.title }}{% endfor %}'],
    ["{% render 'partials/button', url: record_url, label: 'Go' %}"],
    ["{% render 'partials/button' with record as url %}"],
    ["{% include 'partials/button', url: subject %}"],
    ['{% echo subject %}'],
    ['{% raw %}{{ x }}{% endraw %}'],
    ["{% cycle 'a', 'b' %}"],
    ['{% tablerow r in rows %}{% endtablerow %}'],
    ['{% increment n %}'],
    ["{% layout 'other' %}"],
    ['{% if subject | append: "x" %}{% endif %}'],
    ['{{ subject '],
    ['{% case x %}{% when 1 %}{% endcase %}']
  ])('refuses %s', (body) => {
    expect(holderLiquidRefusal(body, null)).not.toBeNull()
  })

  it('allows conditions, plain outputs with formatting filters, layout and blocks', () => {
    const body = `{% layout 'base' %}{%- block content -%}
{% comment %} note {% endcomment %}
{% if count > 0 and status == 'open' %}<p>{{ recipient_name | escape }}, {{ count }} items</p>
{% elsif count == 0 %}<p>{{ subject | default: 'Update' | truncate: 40 }}</p>
{% else %}{{ generated_at | date: '%b %d' }}{% endif %}
{% unless done %}{{ amount | round: 2 }}{% endunless %}
<a href="{{ record_url }}">Open</a>{% endblock %}`
    expect(refused(body)).toBeNull()
  })

  it('every shipped template except the frame saves unchanged', () => {
    const names = readdirSync(TEMPLATES)
      .filter((f) => f.endsWith('.liquid') && f !== 'base.liquid')
      .map((f) => f.replace(/\.liquid$/, ''))
    expect(names.length).toBeGreaterThan(10)
    for (const name of names) {
      const src = readFileSync(join(TEMPLATES, `${name}.liquid`), 'utf8')
      expect(refused(src, src), name).toBeNull()
    }
  })

  it('a shipped tag is trusted only in its own template, never a new one', () => {
    const shipped = "{% render 'partials/button', url: record_url, label: 'Open record' %}"
    expect(holderLiquidRefusal(shipped, shipped)).toBeNull()
    expect(holderLiquidRefusal(shipped, '<p>other</p>')).not.toBeNull()
    // Changing one argument of a shipped tag makes it a new tag.
    expect(
      holderLiquidRefusal(
        "{% render 'partials/button', url: subject, label: 'Open record' %}",
        shipped
      )
    ).not.toBeNull()
  })
})
