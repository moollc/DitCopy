use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn current_version() -> u32 {
    2
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Checkpoint {
    #[serde(default = "current_version")]
    pub version: u32,
    #[serde(default)]
    pub completed: BTreeMap<String, CompletedEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompletedEntry {
    pub bytes: u64,
    #[serde(default)]
    pub hash: String,
    #[serde(default)]
    pub source_mtime_ns: Option<u128>,
    #[serde(default)]
    pub destinations: Vec<String>,
}

impl Default for Checkpoint {
    fn default() -> Self {
        Self {
            version: current_version(),
            completed: BTreeMap::new(),
        }
    }
}

impl Checkpoint {
    /// Remove only DitCopy temporary files belonging to this checkpoint.
    fn clean_stale_temps(path: &Path) -> Result<usize> {
        let parent = checkpoint_parent(path);
        let name = path
            .file_name()
            .ok_or_else(|| anyhow::anyhow!("checkpoint path has no file name: {}", path.display()))?
            .to_string_lossy();
        let prefix = format!("{name}.tmp-");
        let mut removed = 0;
        let entries = match fs::read_dir(parent) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("read checkpoint folder {}", parent.display()));
            }
        };
        for entry in entries {
            let entry = entry?;
            if entry.file_type()?.is_file()
                && entry.file_name().to_string_lossy().starts_with(&prefix)
            {
                fs::remove_file(entry.path()).with_context(|| {
                    format!("remove stale checkpoint temp {}", entry.path().display())
                })?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    pub fn load(path: &Path) -> Result<Self> {
        let journal = journal_path(path);
        let file = match File::open(&journal) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Self::load_snapshot(path),
            Err(e) => {
                return Err(e)
                    .with_context(|| format!("open checkpoint journal {}", journal.display()));
            }
        };
        file.try_lock_shared()
            .with_context(|| format!("lock checkpoint journal {}", journal.display()))?;
        let mut checkpoint = Self::load_snapshot(path)?;
        checkpoint
            .replay(file)
            .with_context(|| format!("read checkpoint journal {}", journal.display()))?;
        Ok(checkpoint)
    }

    fn load_snapshot(path: &Path) -> Result<Self> {
        let file = match File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e).with_context(|| format!("open checkpoint {}", path.display())),
        };
        let cp: Checkpoint = serde_json::from_reader(BufReader::new(file))
            .with_context(|| format!("parse checkpoint {}", path.display()))?;
        if cp.version > current_version() {
            anyhow::bail!("unsupported checkpoint version {}", cp.version);
        }
        Ok(cp)
    }

    // Each newline commits a record. A process killed mid-write can leave a
    // partial tail, but a malformed complete record must fail recovery.
    fn replay(&mut self, input: impl io::Read) -> Result<u64> {
        let mut input = BufReader::new(input);
        let mut line = Vec::new();
        let mut valid_len = 0;
        loop {
            line.clear();
            let len = input.read_until(b'\n', &mut line)?;
            if !line.ends_with(b"\n") {
                return Ok(valid_len);
            }
            let (rel, entry): (String, CompletedEntry) = serde_json::from_slice(&line)
                .with_context(|| format!("parse record at byte {valid_len}"))?;
            self.completed.insert(rel, entry);
            valid_len += len as u64;
        }
    }

    /// Replace the snapshot atomically, then make its directory entry durable.
    fn save(&self, path: &Path) -> Result<()> {
        let temp = temp_path(path);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .with_context(|| format!("create checkpoint temp {}", temp.display()))?;
        let mut file = BufWriter::new(file);
        serde_json::to_writer(&mut file, self)
            .with_context(|| format!("serialize checkpoint {}", temp.display()))?;
        file.flush()
            .with_context(|| format!("write checkpoint temp {}", temp.display()))?;
        file.get_ref()
            .sync_all()
            .with_context(|| format!("sync checkpoint temp {}", temp.display()))?;
        drop(file);
        fs::rename(&temp, path)
            .with_context(|| format!("replace checkpoint {}", path.display()))?;
        sync_parent(path)
    }

    pub fn entry(&self, rel: &str) -> Option<&CompletedEntry> {
        self.completed.get(rel)
    }
}

/// One engine owns the journal for a checkpoint. Normal writes only touch
/// newly completed entries. The journal remains recoverable until the final
/// snapshot has been durably replaced.
pub struct CheckpointJournal {
    path: PathBuf,
    file: File,
    checkpoint: Checkpoint,
    pending: Vec<u8>,
}

impl CheckpointJournal {
    pub fn open(path: &Path) -> Result<Self> {
        let journal = journal_path(path);
        let parent = checkpoint_parent(path);
        fs::create_dir_all(parent)
            .with_context(|| format!("mkdir checkpoint parent {}", parent.display()))?;
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&journal)
            .with_context(|| format!("open checkpoint journal {}", journal.display()))?;
        file.try_lock()
            .with_context(|| format!("lock checkpoint journal {}", journal.display()))?;
        Checkpoint::clean_stale_temps(path)?;
        let mut checkpoint = Checkpoint::load_snapshot(path)?;
        let valid_len = checkpoint
            .replay(&mut file)
            .with_context(|| format!("read checkpoint journal {}", journal.display()))?;
        if valid_len < file.metadata()?.len() {
            file.set_len(valid_len)
                .context("truncate interrupted checkpoint record")?;
        }
        file.seek(SeekFrom::Start(valid_len))?;
        sync_parent(path)?;
        Ok(Self {
            path: path.to_owned(),
            file,
            checkpoint,
            pending: Vec::new(),
        })
    }

    pub fn record(&mut self, rel: String, entry: CompletedEntry) -> Result<()> {
        serde_json::to_writer(&mut self.pending, &(&rel, &entry))
            .context("serialize checkpoint journal entry")?;
        self.pending.push(b'\n');
        self.checkpoint.completed.insert(rel, entry);
        Ok(())
    }

    pub fn flush(&mut self) -> Result<()> {
        if !self.pending.is_empty() {
            self.file
                .write_all(&self.pending)
                .context("append checkpoint journal")?;
            self.file.sync_data().context("sync checkpoint journal")?;
            self.pending.clear();
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<()> {
        self.flush()?;
        self.checkpoint.save(&self.path)?;
        self.file
            .set_len(0)
            .context("reset compacted checkpoint journal")?;
        self.file
            .sync_all()
            .context("sync compacted checkpoint journal")
    }
}

fn checkpoint_parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

fn sync_parent(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        let parent = checkpoint_parent(path);
        File::open(parent)
            .and_then(|dir| dir.sync_all())
            .with_context(|| format!("sync checkpoint directory {}", parent.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn journal_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".journal");
    PathBuf::from(name)
}

fn temp_path(path: &Path) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".tmp-{}-{stamp}", std::process::id()));
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_path(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("ditcopy-checkpoint-{name}-{stamp}.json"))
    }

    #[test]
    fn journal_appends_and_resumes_v2_with_exact_xxh3_hashes() {
        use crate::hash::{HashAlgo, hash_reader};
        use xxhash_rust::xxh3::xxh3_64;

        let dir = test_path("append");
        let path = dir.join("checkpoint.json");
        fs::create_dir_all(&dir).unwrap();
        let v2 = br#"{"version":2,"completed":{"source/original":{"bytes":0,"hash":"2d06800538d394c2","source_mtime_ns":123,"destinations":["backup/original"]}}}"#;
        fs::write(&path, v2).unwrap();
        let journal = journal_path(&path);
        let entries = (0..1025)
            .map(|index: u32| {
                let data = index.to_le_bytes();
                let hash = format!("{:016x}", xxh3_64(&data));
                assert_eq!(
                    hash_reader(data.as_slice(), HashAlgo::Xxh3).unwrap(),
                    (hash.clone(), 4)
                );
                (
                    format!("source/file-{index}"),
                    CompletedEntry {
                        bytes: 4,
                        hash,
                        source_mtime_ns: Some(u64::MAX as u128 + index as u128),
                        destinations: vec![format!("backup/file-{index}")],
                    },
                )
            })
            .collect::<Vec<_>>();

        let mut writer = CheckpointJournal::open(&path).unwrap();
        assert!(CheckpointJournal::open(&path).is_err());
        let mut written = 0;
        for batch in entries[..1024].chunks(64) {
            for (rel, entry) in batch {
                writer.record(rel.clone(), entry.clone()).unwrap();
            }
            writer.flush().unwrap();
            written += batch
                .iter()
                .map(|(rel, entry)| serde_json::to_vec(&(rel, entry)).unwrap().len() + 1)
                .sum::<usize>();
            assert_eq!(writer.file.metadata().unwrap().len(), written as u64);
            assert_eq!(fs::read(&path).unwrap(), v2);
        }
        drop(writer);

        let prefix = fs::read(&journal).unwrap();
        OpenOptions::new()
            .append(true)
            .open(&journal)
            .unwrap()
            .write_all(br#"["interrupted"#)
            .unwrap();
        let recovered = Checkpoint::load(&path).unwrap();
        assert_eq!(recovered.completed.len(), 1025);
        let original = recovered.entry("source/original").unwrap();
        assert_eq!(original.hash, "2d06800538d394c2");
        assert_eq!(original.source_mtime_ns, Some(123));
        assert_eq!(original.destinations, ["backup/original"]);

        let mut writer = CheckpointJournal::open(&path).unwrap();
        let (rel, entry) = entries.last().unwrap();
        writer.record(rel.clone(), entry.clone()).unwrap();
        writer.flush().unwrap();
        drop(writer);
        let appended = fs::read(&journal).unwrap();
        assert!(appended.starts_with(&prefix));
        assert_eq!(appended.split(|b| *b == b'\n').count(), 1026);
        assert_eq!(fs::read(&path).unwrap(), v2);

        CheckpointJournal::open(&path).unwrap().finish().unwrap();
        assert_eq!(fs::metadata(&journal).unwrap().len(), 0);
        let compacted = Checkpoint::load(&path).unwrap();
        assert_eq!(compacted.version, 2);
        assert_eq!(compacted.completed.len(), 1026);
        for (rel, expected) in entries {
            let entry = compacted.entry(&rel).unwrap();
            assert_eq!(entry.hash, expected.hash);
            assert_eq!(entry.bytes, expected.bytes);
            assert_eq!(entry.source_mtime_ns, expected.source_mtime_ns);
            assert_eq!(entry.destinations, expected.destinations);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_new_checkpoint_recovers_from_the_journal_alone() {
        let dir = test_path("journal-only");
        let path = dir.join("checkpoint.json");
        let mut writer = CheckpointJournal::open(&path).unwrap();
        writer
            .record(
                "file".to_owned(),
                CompletedEntry {
                    bytes: 7,
                    ..Default::default()
                },
            )
            .unwrap();
        writer.flush().unwrap();
        assert!(!path.exists());
        drop(writer);
        assert_eq!(
            Checkpoint::load(&path)
                .unwrap()
                .entry("file")
                .unwrap()
                .bytes,
            7
        );

        OpenOptions::new()
            .append(true)
            .open(journal_path(&path))
            .unwrap()
            .write_all(b"broken\n")
            .unwrap();
        assert!(Checkpoint::load(&path).is_err());
        assert!(CheckpointJournal::open(&path).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn old_entries_load_but_lack_authorization_metadata() {
        let path = test_path("legacy");
        fs::write(&path, r#"{"completed":{"a":{"bytes":4,"hash":"abcd"}}}"#).unwrap();
        let loaded = Checkpoint::load(&path).unwrap();
        let entry = loaded.entry("a").unwrap();
        assert_eq!(entry.source_mtime_ns, None);
        assert!(entry.destinations.is_empty());
    }

    #[test]
    fn startup_removes_only_temps_for_the_selected_checkpoint() {
        let dir = test_path("cleanup");
        fs::create_dir(&dir).unwrap();
        let path = dir.join("checkpoint.json");
        let stale = PathBuf::from(format!("{}.tmp-123-456", path.display()));
        let other = PathBuf::from(format!(
            "{}.tmp-123-456",
            path.with_file_name("other.json").display()
        ));
        fs::write(&stale, "stale").unwrap();
        fs::write(&other, "other checkpoint").unwrap();
        assert_eq!(Checkpoint::clean_stale_temps(&path).unwrap(), 1);
        assert!(!stale.exists());
        assert!(other.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_treats_a_missing_checkpoint_folder_as_nothing_to_clean() {
        let dir = test_path("missing-folder")
            .with_extension("")
            .join("nested")
            .join("checkpoint.json");
        assert_eq!(Checkpoint::clean_stale_temps(&dir).unwrap(), 0);
        CheckpointJournal::open(&dir).unwrap().finish().unwrap();
        assert!(dir.exists());
    }
}
