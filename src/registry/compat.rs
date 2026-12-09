//! Off-chain ↔ provider compatibility, decided purely from registry `[compat]`
//! data.
//!
//! An off-chain tool consumes one or more seams (wire protocols); providers —
//! the selected devnet and infra tools — serve seams. The selection is
//! compatible when some selected provider serves a seam the off-chain tool
//! consumes. Tools or providers that declare no seams impose no constraint, and
//! a tool that bundles its own devnet (`self_contained_devnet`) or doesn't
//! list `"devnet"` among its `networks` is incompatible with any separate
//! devnet. The off-chain tool's `networks` also pick the project's default
//! network ([`default_network`]).

use std::collections::HashSet;

use super::loader::Registry;
use super::types::{Network, NetworkSupport, Role, RoleAssignment, Seam, ToolDef};

/// A provider tool (devnet or infra) referenced in a compatibility report.
#[derive(Debug, Clone)]
pub struct ProviderRef {
    pub id: String,
    pub name: String,
}

/// Why an off-chain tool can't be paired with the selected providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IncompatibilityKind {
    /// No selected provider serves a seam the off-chain tool consumes.
    SeamMismatch,
    /// The off-chain tool bundles its own devnet, so a separate one is unused.
    SelfHostedDevnet,
    /// The off-chain tool doesn't run against a local devnet at all.
    DevnetUnsupported,
}

/// An incompatibility between the selected off-chain tool and the selected
/// providers.
#[derive(Debug, Clone)]
pub struct Incompatibility {
    pub off_chain_id: String,
    pub off_chain_name: String,
    /// Human-readable explanation of why the pairing can't work.
    pub reason: String,
    pub kind: IncompatibilityKind,
    /// The selected providers that can't serve the off-chain tool.
    pub providers: Vec<ProviderRef>,
    /// Registry provider ids that would serve the off-chain tool (empty when it
    /// self-hosts).
    pub compatible_providers: Vec<String>,
    /// Off-chain tool ids that would work with the selected providers.
    pub compatible_off_chain: Vec<String>,
}

/// Check a selection for an off-chain ↔ provider incompatibility. Returns
/// `None` when the selection is coherent.
pub fn check(assignments: &[RoleAssignment], registry: &Registry) -> Option<Incompatibility> {
    let off_chain = assignment_tool(assignments, Role::OffChain, registry)?;
    let devnet = assignment_tool(assignments, Role::Devnet, registry);

    // A self-hosting tool makes any separate devnet redundant.
    if let Some(d) = devnet.filter(|_| off_chain.compat.self_contained_devnet) {
        return Some(Incompatibility {
            off_chain_id: off_chain.id.clone(),
            off_chain_name: off_chain.name.clone(),
            reason: format!(
                "{} provides its own embedded devnet, so a separate devnet isn't used",
                off_chain.name
            ),
            kind: IncompatibilityKind::SelfHostedDevnet,
            providers: vec![provider_ref(d)],
            compatible_providers: compatible_providers_for(off_chain, registry),
            compatible_off_chain: off_chain_for(&[d], registry),
        });
    }

    // A tool limited to public networks has no use for a local devnet.
    if let Some(d) = devnet.filter(|_| !off_chain.compat.supports_devnet()) {
        let supported = off_chain
            .compat
            .networks
            .as_ref()
            .map_or_else(String::new, NetworkSupport::label);
        return Some(Incompatibility {
            off_chain_id: off_chain.id.clone(),
            off_chain_name: off_chain.name.clone(),
            reason: format!(
                "{} doesn't run against a local devnet (it supports {supported})",
                off_chain.name
            ),
            kind: IncompatibilityKind::DevnetUnsupported,
            providers: vec![provider_ref(d)],
            compatible_providers: compatible_providers_for(off_chain, registry),
            compatible_off_chain: off_chain_for(&[d], registry),
        });
    }

    let providers: Vec<&ToolDef> = devnet
        .into_iter()
        .chain(
            assignments
                .iter()
                .filter(|a| a.role == Role::Infrastructure)
                .filter_map(|a| registry.get(&a.tool_id)),
        )
        .filter(|p| !p.compat.serves.is_empty())
        .collect();

    // With nothing to match against, the off-chain tool falls back to a public
    // provider per the interface contract.
    if off_chain.compat.consumes.is_empty() || providers.is_empty() {
        return None;
    }

    let served = served_seams(&providers);
    if off_chain.compat.consumes.iter().any(|s| served.contains(s)) {
        return None;
    }

    Some(Incompatibility {
        off_chain_id: off_chain.id.clone(),
        off_chain_name: off_chain.name.clone(),
        reason: format!(
            "{} speaks {}, which none of the selected providers serve",
            off_chain.name,
            seam_list(&off_chain.compat.consumes),
        ),
        // A self-hosting tool is still steered to its own devnet.
        kind: if off_chain.compat.self_contained_devnet {
            IncompatibilityKind::SelfHostedDevnet
        } else {
            IncompatibilityKind::SeamMismatch
        },
        providers: providers.iter().copied().map(provider_ref).collect(),
        compatible_providers: compatible_providers_for(off_chain, registry),
        compatible_off_chain: off_chain_for(&providers, registry),
    })
}

fn assignment_tool<'a>(
    assignments: &[RoleAssignment],
    role: Role,
    registry: &'a Registry,
) -> Option<&'a ToolDef> {
    assignments
        .iter()
        .find(|a| a.role == role)
        .and_then(|a| registry.get(&a.tool_id))
}

fn provider_ref(tool: &ToolDef) -> ProviderRef {
    ProviderRef {
        id: tool.id.clone(),
        name: tool.name.clone(),
    }
}

fn served_seams(providers: &[&ToolDef]) -> HashSet<Seam> {
    providers
        .iter()
        .flat_map(|p| p.compat.serves.iter().copied())
        .collect()
}

/// The project's default network: the first of [`Network::ALL`] the selected
/// off-chain tool supports (preview when there is none, or it doesn't limit
/// its networks).
pub fn default_network(assignments: &[RoleAssignment], registry: &Registry) -> Network {
    assignment_tool(assignments, Role::OffChain, registry)
        .and_then(|t| t.compat.networks.as_ref())
        .and_then(|n| n.public.first().copied())
        .unwrap_or(Network::Preview)
}

/// The selected off-chain tool when it doesn't support `network`, with the
/// networks it does support. For a project whose network is already fixed (in
/// its `.env`), such as one being updated with `add`.
pub fn unsupported_network<'a>(
    assignments: &[RoleAssignment],
    network: Network,
    registry: &'a Registry,
) -> Option<(&'a ToolDef, &'a NetworkSupport)> {
    let off_chain = assignment_tool(assignments, Role::OffChain, registry)?;
    let networks = off_chain.compat.networks.as_ref()?;
    (!off_chain.compat.supports_network(network)).then_some((off_chain, networks))
}

/// Devnet/infra tool ids whose served seams overlap the off-chain tool's
/// consumed seams (devnets only if the off-chain tool runs against one).
fn compatible_providers_for(off_chain: &ToolDef, registry: &Registry) -> Vec<String> {
    let devnet_ok = off_chain.compat.supports_devnet() && !off_chain.compat.self_contained_devnet;
    let mut ids: Vec<String> = registry
        .all_tools()
        .iter()
        .filter(|t| {
            (devnet_ok && t.roles.contains_key(&Role::Devnet))
                || t.roles.contains_key(&Role::Infrastructure)
        })
        .filter(|t| {
            t.compat
                .serves
                .iter()
                .any(|s| off_chain.compat.consumes.contains(s))
        })
        .map(|t| t.id.clone())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Off-chain tool ids that consume any seam these providers serve (and, when a
/// devnet is among them, that run against a local devnet).
fn off_chain_for(providers: &[&ToolDef], registry: &Registry) -> Vec<String> {
    let served = served_seams(providers);
    let has_devnet = providers
        .iter()
        .any(|p| p.roles.contains_key(&Role::Devnet));
    let mut ids: Vec<String> = registry
        .tools_for_role(Role::OffChain)
        .iter()
        .filter(|o| o.compat.consumes.iter().any(|s| served.contains(s)))
        .filter(|o| !has_devnet || o.compat.supports_devnet())
        .map(|o| o.id.clone())
        .collect();
    ids.sort();
    ids
}

fn seam_list(seams: &[Seam]) -> String {
    seams
        .iter()
        .copied()
        .map(Seam::label)
        .collect::<Vec<_>>()
        .join(" or ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Registry {
        Registry::load().expect("registry should load")
    }

    fn a(role: Role, tool: &str) -> RoleAssignment {
        RoleAssignment {
            role,
            tool_id: tool.to_string(),
        }
    }

    #[test]
    fn blockfrost_offchain_with_yaci_is_compatible() {
        let reg = registry();
        let sel = vec![a(Role::OffChain, "evolution"), a(Role::Devnet, "yaci")];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn mesh_with_dolos_infra_is_compatible() {
        let reg = registry();
        // Mesh speaks UTxORPC; Dolos infra serves it.
        let sel = vec![
            a(Role::OffChain, "meshjs"),
            a(Role::Infrastructure, "dolos"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn evolution_with_kupmios_is_compatible() {
        let reg = registry();
        let sel = vec![
            a(Role::OffChain, "evolution"),
            a(Role::Infrastructure, "kupo"),
            a(Role::Infrastructure, "ogmios"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn evolution_with_dolos_infra_is_incompatible() {
        let reg = registry();
        // Evolution has no UTxORPC provider, so Dolos (u5c only) can't feed it.
        let sel = vec![
            a(Role::OffChain, "evolution"),
            a(Role::Infrastructure, "dolos"),
        ];
        let inc = check(&sel, &reg).expect("evolution + dolos infra should be incompatible");
        assert_eq!(inc.off_chain_id, "evolution");
        assert!(inc.providers.iter().any(|p| p.id == "dolos"));
    }

    #[test]
    fn lucid_evolution_with_yaci_is_compatible() {
        let reg = registry();
        let sel = vec![a(Role::OffChain, "lucid"), a(Role::Devnet, "yaci")];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn lucid_evolution_with_kupmios_is_compatible() {
        let reg = registry();
        let sel = vec![
            a(Role::OffChain, "lucid"),
            a(Role::Infrastructure, "kupo"),
            a(Role::Infrastructure, "ogmios"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn lucid_evolution_with_dolos_infra_is_incompatible() {
        let reg = registry();
        // Lucid Evolution's UTxORPC provider only supports Lucid 0.4.x (the
        // template uses 0.8.x), so Dolos (u5c only) can't feed it yet.
        let sel = vec![a(Role::OffChain, "lucid"), a(Role::Infrastructure, "dolos")];
        let inc = check(&sel, &reg).expect("lucid + dolos infra should be incompatible");
        assert_eq!(inc.off_chain_id, "lucid");
        assert!(inc.providers.iter().any(|p| p.id == "dolos"));
    }

    #[test]
    fn blaze_with_yaci_is_compatible() {
        let reg = registry();
        let sel = vec![a(Role::OffChain, "blaze"), a(Role::Devnet, "yaci")];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn blaze_with_kupmios_is_compatible() {
        let reg = registry();
        let sel = vec![
            a(Role::OffChain, "blaze"),
            a(Role::Infrastructure, "kupo"),
            a(Role::Infrastructure, "ogmios"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn blaze_with_dolos_infra_is_incompatible() {
        let reg = registry();
        // Blaze has no compatible UTxORPC provider, so Dolos (u5c only) can't feed it.
        let sel = vec![a(Role::OffChain, "blaze"), a(Role::Infrastructure, "dolos")];
        let inc = check(&sel, &reg).expect("blaze + dolos infra should be incompatible");
        assert_eq!(inc.off_chain_id, "blaze");
        assert!(inc.providers.iter().any(|p| p.id == "dolos"));
    }

    #[test]
    fn pycardano_with_yaci_is_compatible() {
        let reg = registry();
        let sel = vec![a(Role::OffChain, "pycardano"), a(Role::Devnet, "yaci")];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn pycardano_with_kupmios_is_incompatible() {
        let reg = registry();
        // The template only uses PyCardano's Blockfrost backend.
        let sel = vec![
            a(Role::OffChain, "pycardano"),
            a(Role::Infrastructure, "kupo"),
            a(Role::Infrastructure, "ogmios"),
        ];
        let inc = check(&sel, &reg).expect("pycardano + kupmios should be incompatible");
        assert_eq!(inc.off_chain_id, "pycardano");
    }

    #[test]
    fn tx3_with_yaci_is_incompatible() {
        let reg = registry();
        let sel = vec![a(Role::OffChain, "tx3"), a(Role::Devnet, "yaci")];
        let inc = check(&sel, &reg).expect("tx3 + yaci should be incompatible");
        assert_eq!(inc.off_chain_id, "tx3");
        assert_eq!(inc.kind, IncompatibilityKind::SelfHostedDevnet);
        assert!(inc.providers.iter().any(|p| p.id == "yaci"));
        assert!(inc.compatible_providers.is_empty());
    }

    #[test]
    fn tx3_with_incompatible_infra_is_incompatible() {
        let reg = registry();
        // Tx3 speaks TRP; Kupo can't serve it, and Tx3 self-hosts anyway.
        let sel = vec![a(Role::OffChain, "tx3"), a(Role::Infrastructure, "kupo")];
        let inc = check(&sel, &reg).expect("tx3 + kupo should be incompatible");
        assert!(inc.providers.iter().any(|p| p.id == "kupo"));
        assert_eq!(inc.kind, IncompatibilityKind::SelfHostedDevnet);
    }

    #[test]
    fn compatible_devnet_saves_an_incompatible_infra() {
        let reg = registry();
        // Yaci feeds Evolution (Blockfrost); an extra Dolos infra doesn't break it.
        let sel = vec![
            a(Role::OffChain, "evolution"),
            a(Role::Devnet, "yaci"),
            a(Role::Infrastructure, "dolos"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn supplementary_infra_imposes_no_constraint() {
        let reg = registry();
        // cardano-node serves no off-chain seam, so it never conflicts.
        let sel = vec![
            a(Role::OffChain, "evolution"),
            a(Role::Infrastructure, "cardano-node"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn tx3_without_provider_is_compatible() {
        let reg = registry();
        assert!(check(&[a(Role::OffChain, "tx3")], &reg).is_none());
    }

    /// The registry with Evolution limited to `networks` (no shipped tool
    /// limits its networks yet).
    fn registry_with_evolution_networks(public: &[Network], devnet: bool) -> Registry {
        let mut reg = registry();
        reg.set_networks_for_test(
            "evolution",
            NetworkSupport {
                public: public.to_vec(),
                devnet,
            },
        );
        reg
    }

    #[test]
    fn public_only_offchain_with_devnet_is_incompatible() {
        let reg = registry_with_evolution_networks(&[Network::Preprod, Network::Mainnet], false);
        let sel = vec![a(Role::OffChain, "evolution"), a(Role::Devnet, "yaci")];
        let inc = check(&sel, &reg).expect("a public-only tool can't use a devnet");
        assert_eq!(inc.kind, IncompatibilityKind::DevnetUnsupported);
        assert!(inc.reason.contains("preprod, mainnet"), "{}", inc.reason);
        assert!(inc.providers.iter().any(|p| p.id == "yaci"));
        // Yaci serves Evolution's seam, but no devnet is suggested.
        assert!(!inc.compatible_providers.contains(&"yaci".to_string()));
        // The other off-chain tools that do run on Yaci are.
        assert!(!inc.compatible_off_chain.contains(&"evolution".to_string()));
        assert!(inc.compatible_off_chain.contains(&"meshjs".to_string()));
    }

    #[test]
    fn public_only_offchain_with_infra_is_compatible() {
        let reg = registry_with_evolution_networks(&[Network::Preprod], false);
        let sel = vec![
            a(Role::OffChain, "evolution"),
            a(Role::Infrastructure, "kupo"),
            a(Role::Infrastructure, "ogmios"),
        ];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn devnet_listed_offchain_with_devnet_is_compatible() {
        let reg = registry_with_evolution_networks(&[Network::Preprod], true);
        let sel = vec![a(Role::OffChain, "evolution"), a(Role::Devnet, "yaci")];
        assert!(check(&sel, &reg).is_none());
    }

    #[test]
    fn devnet_unsupported_offchain_is_not_suggested_for_devnets() {
        // Evolution is limited; a seam mismatch against Yaci mustn't suggest it.
        let reg = registry_with_evolution_networks(&[Network::Preprod], false);
        let sel = vec![a(Role::OffChain, "tx3"), a(Role::Devnet, "yaci")];
        let inc = check(&sel, &reg).unwrap();
        assert!(!inc.compatible_off_chain.contains(&"evolution".to_string()));
    }

    #[test]
    fn default_network_is_preview_without_limits() {
        let reg = registry();
        assert_eq!(
            default_network(&[a(Role::OffChain, "evolution")], &reg),
            Network::Preview
        );
        assert_eq!(
            default_network(&[a(Role::OnChain, "aiken")], &reg),
            Network::Preview
        );
    }

    #[test]
    fn default_network_is_first_supported() {
        let reg = registry_with_evolution_networks(&[Network::Preprod, Network::Mainnet], false);
        let sel = vec![a(Role::OnChain, "aiken"), a(Role::OffChain, "evolution")];
        assert_eq!(default_network(&sel, &reg), Network::Preprod);
        let reg = registry_with_evolution_networks(&[Network::Mainnet], false);
        assert_eq!(default_network(&sel, &reg), Network::Mainnet);
    }

    #[test]
    fn unsupported_network_reports_the_limited_tool() {
        let reg = registry_with_evolution_networks(&[Network::Preprod], false);
        let sel = vec![a(Role::OffChain, "evolution")];
        let (tool, networks) =
            unsupported_network(&sel, Network::Preview, &reg).expect("preview is unsupported");
        assert_eq!(tool.id, "evolution");
        assert_eq!(networks.public, vec![Network::Preprod]);
        assert!(unsupported_network(&sel, Network::Preprod, &reg).is_none());
        // Unlimited tools support every network.
        let reg = registry();
        assert!(unsupported_network(&sel, Network::Mainnet, &reg).is_none());
    }

    #[test]
    fn no_offchain_is_compatible() {
        let reg = registry();
        assert!(check(&[a(Role::Devnet, "yaci")], &reg).is_none());
    }
}
