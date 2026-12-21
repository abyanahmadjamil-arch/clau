//! Server plugin, skill, and config-document extension endpoints
//! (`packages/protocol/src/groups/plugin.ts`, `anomalyco/opencode#64511`, `#64525`, `#64527`, `#63125`):
//! - `GET /api/plugin`
//! - `POST /api/plugin/check`
//! - `POST /api/plugin/update`
//! - `GET /api/skill`
//! - `GET /api/config`
//!
//! Older OpenCode servers (`v2.2.6`, `v2.3.0`) may answer `404` / `405` / `501` on newer routes
//! such as `/api/plugin/check` and `/api/plugin/update`. All calls return
//! [`PluginEndpoint::Unsupported`] for those statuses so Settings hides update/Console controls
//! quietly with zero error toasts, while preserving typed [`WireError`]s for auth, captive
//! portals, and genuine server failures.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, json};

use super::{Server, encode_component};
use crate::integration::{location_query, with_location_query};
use crate::json::lenient::{
    KeyStr, StrictIgnored, StrictLenientBool, StrictLenientString, lenient_arms, strict_drain_seq,
};
use crate::model::{PluginGuiDescriptor, PluginInfo, SkillInfo, parse_plugin_gui, parse_plugin_gui_files, parse_plugins};
use crate::wire_error::{WireError, WireKind};

/// Outcome of calling an extension endpoint that older servers may not implement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PluginEndpoint<T> {
    Supported(T),
    /// Server answered 404/405/501 (not `PluginNotFoundError`): route is absent on this server.
    Unsupported,
}

impl<T> PluginEndpoint<T> {
    pub fn is_supported(&self) -> bool {
        matches!(self, Self::Supported(_))
    }

    pub fn into_option(self) -> Option<T> {
        match self {
            Self::Supported(value) => Some(value),
            Self::Unsupported => None,
        }
    }
}

/// Whether `err` means the server does not expose this plugin/extension route.
///
/// A `404` tagged `PluginNotFoundError` or `LocationNotFoundError` comes from a server that DOES
/// support the plugin API, so it stays a typed error rather than disabling controls. Captive
/// portals, `401` sign-outs, and transport errors also remain typed errors.
fn is_plugin_not_found(err: &WireError) -> bool {
    matches!(&err.kind, WireKind::Status { status: 404, tag: Some(tag), .. } if tag == "PluginNotFoundError")
}

pub fn is_plugin_endpoint_unsupported(err: &WireError) -> bool {
    match &err.kind {
        WireKind::Status { status: 404, tag, .. } => {
            !matches!(tag.as_deref(), Some("PluginNotFoundError" | "LocationNotFoundError"))
        }
        WireKind::Status { status: 405 | 501, .. } => true,
        _ => false,
    }
}

struct FlagLocationDir(Option<String>);

impl<'de> Deserialize<'de> for FlagLocationDir {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            lenient_arms!(FlagLocationDir, FlagLocationDir(None));
            fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
                strict_drain_seq(seq)?;
                Ok(FlagLocationDir(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut dir = None;
                while let Some(k) = map.next_key::<KeyStr<'de>>()? {
                    if &*k == "directory" {
                        dir = map.next_value::<StrictLenientString>()?.0;
                    } else {
                        map.next_value::<StrictIgnored>()?;
                    }
                }
                Ok(FlagLocationDir(dir))
            }
        }
        d.deserialize_any(V)
    }
}

struct FlagDataMap(Option<BTreeMap<String, bool>>);

impl<'de> Deserialize<'de> for FlagDataMap {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            lenient_arms!(FlagDataMap, FlagDataMap(None));
            fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
                strict_drain_seq(seq)?;
                Ok(FlagDataMap(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut flags = BTreeMap::new();
                while let Some(k) = map.next_key::<KeyStr<'de>>()? {
                    match map.next_value::<StrictLenientBool>()?.0 {
                        Some(b) => {
                            flags.insert(k.0.into_owned(), b);
                        }
                        None => {
                            flags.remove(&*k);
                        }
                    }
                }
                Ok(FlagDataMap(Some(flags)))
            }
        }
        d.deserialize_any(V)
    }
}

#[derive(Default)]
struct RawFlags {
    canonical: Option<String>,
    flags: Option<BTreeMap<String, bool>>,
}

impl<'de> Deserialize<'de> for RawFlags {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            lenient_arms!(RawFlags, RawFlags::default());
            fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
                strict_drain_seq(seq)?;
                Ok(RawFlags::default())
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut canonical = None;
                let mut flags = None;
                while let Some(k) = map.next_key::<KeyStr<'de>>()? {
                    match &*k {
                        "location" => {
                            canonical = map
                                .next_value::<FlagLocationDir>()?
                                .0
                                .filter(|s| !s.is_empty());
                        }
                        "data" => flags = map.next_value::<FlagDataMap>()?.0,
                        _ => {
                            map.next_value::<StrictIgnored>()?;
                        }
                    }
                }
                Ok(RawFlags { canonical, flags })
            }
        }
        d.deserialize_any(V)
    }
}

fn parse_flags_bytes(bytes: &[u8]) -> Result<RawFlags, String> {
    crate::json::from_slice::<RawFlags>(bytes).map_err(|e| e.to_string())
}

impl Server {
    /// `GET /api/plugin` (`plugin.list`), waiting out startup 503 while plugins load.
    pub async fn list_plugins(&self, dir: Option<&str>) -> Result<PluginEndpoint<Vec<PluginInfo>>, WireError> {
        let path = format!("/api/plugin{}", location_query(dir));
        match self.get_ready_json_with(&path, PluginInfo::parse_plugins_bytes).await {
            Ok(plugins) => Ok(PluginEndpoint::Supported(plugins)),
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/plugin/gui?id=<id>` (`plugin.gui`, `packages/protocol/src/groups/plugin.ts`):
    /// reads an active plugin's Psychoscript `./gui-experimental` manifest descriptor.
    ///
    /// Returns `Ok(PluginEndpoint::Supported(None))` on `404 PluginNotFoundError` (plugin removed
    /// or exports no supported Psychoscript manifest) and `Ok(PluginEndpoint::Unsupported)` on
    /// older servers without the route.
    pub async fn plugin_gui(
        &self,
        dir: Option<&str>,
        id: &str,
    ) -> Result<PluginEndpoint<Option<PluginGuiDescriptor>>, WireError> {
        let path = with_location_query(&format!("/api/plugin/gui?id={}", encode_component(id)), dir);
        match self.get_ready(&path).await {
            Ok(v) => match parse_plugin_gui(&v) {
                Some(desc) => Ok(PluginEndpoint::Supported(Some(desc))),
                None => Err(WireError::new(
                    "GET",
                    &path,
                    WireKind::Shape("invalid Plugin.GuiBundle payload".to_owned()),
                )),
            },
            Err(e) if is_plugin_not_found(&e) => Ok(PluginEndpoint::Supported(None)),
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/experimental/plugin/gui/file/list?id=<id>`: lists kept files and byte sizes.
    pub async fn plugin_gui_files(
        &self,
        dir: Option<&str>,
        id: &str,
    ) -> Result<PluginEndpoint<Option<Vec<(String, u64)>>>, WireError> {
        let path = with_location_query(&format!("/api/experimental/plugin/gui/file/list?id={}", encode_component(id)), dir);
        match self.get_ready(&path).await {
            Ok(v) => match parse_plugin_gui_files(&v) {
                Some(files) => Ok(PluginEndpoint::Supported(Some(files))),
                None => Err(WireError::new(
                    "GET",
                    &path,
                    WireKind::Shape("invalid Plugin.GuiFile list payload".to_owned()),
                )),
            },
            Err(e) if is_plugin_not_found(&e) => Ok(PluginEndpoint::Supported(None)),
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/experimental/plugin/gui/file/read?id=<id>&path=<rel>`: streams raw file bytes.
    pub async fn plugin_gui_file(
        &self,
        dir: Option<&str>,
        id: &str,
        rel_path: &str,
        limit: u64,
    ) -> Result<Vec<u8>, WireError> {
        let base = format!(
            "/api/experimental/plugin/gui/file/read?id={}&path={}",
            encode_component(id),
            encode_component(rel_path),
        );
        self.get_bytes_with_limit(&with_location_query(&base, dir), limit).await
    }

    /// Lists and downloads a remote plugin's UTF-8 GUI files under native `read_files_checked` caps.
    /// Returns `Ok(Supported(Err(msg)))` when the folder exceeds file-count or byte limits, without
    /// downloading oversized files, and `Ok(Unsupported)` on servers lacking the experimental routes.
    pub async fn fetch_plugin_gui_files(
        &self,
        dir: Option<&str>,
        id: &str,
    ) -> Result<PluginEndpoint<Option<Result<Vec<(String, String)>, String>>>, WireError> {
        const MAX_FILES: usize = 512;
        const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
        const MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
        let listed = match self.plugin_gui_files(dir, id).await? {
            PluginEndpoint::Unsupported => return Ok(PluginEndpoint::Unsupported),
            PluginEndpoint::Supported(None) => return Ok(PluginEndpoint::Supported(None)),
            PluginEndpoint::Supported(Some(list)) => list,
        };
        if listed.len() > MAX_FILES {
            return Ok(PluginEndpoint::Supported(Some(Err(format!("plugin folder exceeds {MAX_FILES} file limit")))));
        }
        let mut declared_total = 0u64;
        for (_, bytes) in &listed {
            if *bytes > MAX_FILE_BYTES {
                return Ok(PluginEndpoint::Supported(Some(Err("plugin file exceeds 2 MiB limit".to_owned()))));
            }
            declared_total = declared_total.saturating_add(*bytes);
            if declared_total > MAX_TOTAL_BYTES {
                return Ok(PluginEndpoint::Supported(Some(Err("plugin folder exceeds 16 MiB total size limit".to_owned()))));
            }
        }
        let mut files = Vec::with_capacity(listed.len());
        let mut total = 0u64;
        for (rel, _) in listed {
            let raw = self.plugin_gui_file(dir, id, &rel, MAX_FILE_BYTES).await?;
            let Ok(text) = String::from_utf8(raw) else { continue };
            total = total.saturating_add(text.len() as u64);
            if total > MAX_TOTAL_BYTES {
                return Ok(PluginEndpoint::Supported(Some(Err("plugin folder exceeds 16 MiB total size limit".to_owned()))));
            }
            files.push((rel, text));
        }
        Ok(PluginEndpoint::Supported(Some(Ok(files))))
    }

    /// `POST /api/plugin/check` (`plugin.check`): checks one or all package plugins for updates.
    pub async fn check_plugin_updates(&self, target: Option<&str>) -> Result<PluginEndpoint<Vec<PluginInfo>>, WireError> {
        let body = match target {
            Some(t) => json!({ "target": t }),
            None => json!({}),
        };
        match self.write_within("POST", "/api/plugin/check", Some(body), Duration::from_secs(60)).await {
            Ok(v) => Ok(PluginEndpoint::Supported(parse_plugins(&v))),
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `POST /api/plugin/update` (`plugin.update`, 204 No Content): installs updates for `targets`
    /// and asks the server to reload affected locations.
    pub async fn update_plugins(&self, targets: &[String]) -> Result<PluginEndpoint<()>, WireError> {
        let body = json!({ "targets": targets });
        match self.write_within("POST", "/api/plugin/update", Some(body), Duration::from_secs(120)).await {
            Ok(_) => Ok(PluginEndpoint::Supported(())),
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/skill` (`skill.list`), waiting out startup 503 while plugins load.
    pub async fn list_skills(&self, dir: Option<&str>) -> Result<PluginEndpoint<Vec<SkillInfo>>, WireError> {
        let path = format!("/api/skill{}", location_query(dir));
        match self.get_ready_json_with(&path, SkillInfo::parse_skills_bytes).await {
            Ok(skills) => Ok(PluginEndpoint::Supported(skills)),
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/config` (`config.get`) entries array for reading Console extension sources or LSPs.
    pub async fn config_entries(&self, dir: Option<&str>) -> Result<PluginEndpoint<Vec<Value>>, WireError> {
        let path = format!("/api/config{}", location_query(dir));
        match self.get(&path).await {
            Ok(v) => {
                let entries = v["data"]
                    .as_array()
                    .or_else(|| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                Ok(PluginEndpoint::Supported(entries))
            }
            Err(e) if is_plugin_endpoint_unsupported(&e) => Ok(PluginEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// Resolved UI feature flags for `directory` (`GET /api/experimental/flag`,
    /// `packages/protocol/src/groups/flag.ts`, `packages/client/src/solid/data.ts:244-252`).
    /// Distinguishes an older server without the endpoint (404/405/501 without
    /// `LocationNotFoundError` -> `Unsupported`) and an absent directory (404
    /// `LocationNotFoundError` -> `LocationNotFound`) from transient/malformed errors (`Failed`),
    /// preserving the canonical `location.directory` returned by the server.
    pub async fn flags(&self, directory: Option<&str>) -> super::FlagsOutcome {
        let path = format!("/api/experimental/flag{}", location_query(directory));
        match self.get_json_with(&path, parse_flags_bytes).await {
            Ok(RawFlags { canonical, flags: Some(flags) }) => {
                super::FlagsOutcome::Loaded { canonical, flags }
            }
            Ok(RawFlags { flags: None, .. }) => super::FlagsOutcome::Failed,
            Err(err) => match err.kind {
                WireKind::Status { status: 404, ref tag, .. } => {
                    if tag.as_deref() == Some("LocationNotFoundError") {
                        super::FlagsOutcome::LocationNotFound
                    } else {
                        super::FlagsOutcome::Unsupported
                    }
                }
                WireKind::Status { status: 405 | 501, .. }
                | WireKind::NotOpenCode { status: 404 | 405 | 501, .. } => {
                    super::FlagsOutcome::Unsupported
                }
                _ => super::FlagsOutcome::Failed,
            },
        }
    }
}