import type { DocSection } from '../types'

/** Hub program 2, idea #11: Add an Azure deploy location (the twin of the AWS one). */
export const hubAzureLocationsDocs: DocSection = {
  id: 'hub-azure-locations',
  label: 'Azure deploy locations',
  content: [
    { type: 'h1', id: 'hub-azure-locations', text: 'Azure deploy locations' },
    {
      type: 'p',
      text: 'Add an Azure location (Hosting → Deploy locations) builds a virtual machine in your Azure subscription that the Hub can put any number of new apps on. It works like an AWS deploy location: one plan, one approval and one run make the network, the machine, the Hub agent and the Docker deploy location; Create app then lists it like any other Docker deploy location once its build is ready. Hub mode only, administrators only.'
    },
    { type: 'h2', id: 'hub-azure-locations-makes', text: 'What it makes' },
    {
      type: 'ul',
      items: [
        'A resource group `nvr-<key>` in the subscription you pick (one of the Azure connection’s subscriptions), and in it a new virtual network with one subnet (the first /24 of the range you give, /16 to /27). An existing network is not offered.',
        'One network security group on the machine’s network interface: the Hub agent’s port (7480) open to the Hub’s addresses, and ports 80 and 443 open to the world for Let’s Encrypt.',
        'A Standard static public IP and a network interface.',
        'A Linux virtual machine (default Standard_B2s, 64 GiB Standard SSD) running Ubuntu 24.04 LTS. The newest image version is looked up when you plan and written into the plan, so a newer image later makes the plan stale. Arm sizes (a `p` in the size, such as Standard_D2ps_v5) get the arm64 image. The OS disk is deleted with the machine.',
        'Traefik (Let’s Encrypt) and the Hub agent in a single-node Docker swarm, started by the machine’s boot script (cloud-init) on first boot.',
        'An Azure DNS zone you already manage is required: app names are records in it, made by Create app (DNS mode `azure_dns`). Other public Azure DNS zones the Hub manages on the same connection can hold extra names.'
      ]
    },
    {
      type: 'note',
      text: 'Certificates come from Let’s Encrypt on the machine only. There is no Azure load balancer mode.'
    },
    { type: 'h2', id: 'hub-azure-locations-trust', text: 'How the agent is enrolled and trusted' },
    {
      type: 'p',
      text: 'As on AWS: the boot script holds only the hash of a one-time enrol code; the machine makes the agent’s certificate itself and prints its fingerprint to the serial console. The Hub reads that line from the VM’s boot diagnostics log (a short-lived link Azure hands out; nothing of the Hub is sent to storage), pins it, enrols the agent with its token, and saves the deploy location. Two different fingerprints in the log stop the build (`PIN_AMBIGUOUS`). If the boot script itself stops (it waits up to 10 minutes for Ubuntu’s own first-boot updates to let go of the package lock), it prints a marker and the build stops at once with the console’s last lines (`BOOT_SCRIPT_FAILED`) instead of waiting out its 15 minutes.'
    },
    {
      type: 'p',
      text: 'Azure needs an SSH key on a Linux machine. Give your own public key for break-glass sign-in, or leave it empty: the Hub then gives the machine a key whose private half it never keeps. Port 22 is never opened either way.'
    },
    { type: 'h2', id: 'hub-azure-locations-databases', text: 'Shared database' },
    {
      type: 'ul',
      items: [
        'Azure Database for PostgreSQL (flexible server, Burstable Standard_B1ms by default, PostgreSQL 14–16, storage one of Azure’s fixed sizes from 32 GiB to 16 TiB): made after the machine, with its firewall letting in only the machine’s public IP and the Hub’s addresses, TLS always required. It is linked as the location’s database server; the Hub makes each app’s database on it. The Hub’s addresses must be its own, not the whole internet (`DB_NEEDS_HUB_ADDRESS`).',
        'Neon: one Neon project in the Neon region of the Azure region (eastus2, westus3 or germanywestcentral; elsewhere `NEON_REGION_UNAVAILABLE`).',
        'Or none: apps then use a database on the machine, or a server elsewhere.'
      ]
    },
    {
      type: 'h2',
      id: 'hub-azure-locations-upkeep',
      text: 'Updates, reboots and the Hub’s address'
    },
    {
      type: 'p',
      text: 'Security updates install every day (unattended-upgrades) without rebooting. Agent and Traefik updates, the reboot status, automatic reboots in a maintenance window and Reboot now work exactly as on an AWS location. When the Hub’s outgoing address changes, the address update rewrites only the agent-port rules of the security group (80 and 443 stay) and the database’s Hub firewall rules.'
    },
    { type: 'h2', id: 'hub-azure-locations-remove', text: 'Removing a location' },
    {
      type: 'p',
      text: 'Remove deletes, in order: the Hub’s records, a Neon project, the machine, its network interface, its public IP, the PostgreSQL server, the security group, the subnet, the network, and last the resource group (Azure refuses to empty a group the Hub did not empty itself, so nothing else in it is ever deleted). Parts Azure still reports in use are tried again for up to 20 minutes. The DNS zone always stays. Type the location key to confirm.'
    },
    { type: 'h2', id: 'hub-azure-locations-identity', text: 'Which parts are the Hub’s' },
    {
      type: 'p',
      text: 'Every part carries the tags `nivaro-hub-resource` (the Hub’s row) and `nivaro-hub-hub` (this Hub’s identity); DNS records carry them in their metadata. A create that finds a part of the same name re-uses it only when both tags name this row and this Hub; anything else is refused (`ALREADY_EXISTS`: adopt it instead).'
    },
    { type: 'h2', id: 'hub-azure-locations-access', text: 'What the Azure app registration needs' },
    {
      type: 'p',
      text: 'On the subscription: Network Contributor and Virtual Machine Contributor (or Contributor) to build and remove a location, DNS Zone Contributor on the zone’s resource group, and Cost Management Reader for the cost feed. The plan prices the machine, its disk, the public IP and the database from the Azure Retail Prices API; an unknown size is an unknown price, which an administrator still starts.'
    }
  ]
}
