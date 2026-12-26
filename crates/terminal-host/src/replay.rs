use std::collections::VecDeque;
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ReplayChunk {
    pub sequence: u64,
    pub data: Vec<u8>,
}
pub(crate) struct ReplayBuffer {
    chunks: VecDeque<ReplayChunk>,
    bytes: usize,
    limit: usize,
    next_sequence: u64,
}
impl ReplayBuffer {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            chunks: VecDeque::new(),
            bytes: 0,
            limit,
            next_sequence: 1,
        }
    }
    pub(crate) fn push(&mut self, data: Vec<u8>) -> ReplayChunk {
        let sequence = self.next_sequence;
        self.next_sequence = self.next_sequence.saturating_add(1);
        // Bound only the reconnect history, not the live PTY output.
        let retained = &data[data.len().saturating_sub(self.limit)..];
        self.bytes += retained.len();
        self.chunks.push_back(ReplayChunk {
            sequence,
            data: retained.to_vec(),
        });
        while self.bytes > self.limit {
            let Some(removed) = self.chunks.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(removed.data.len());
        }
        ReplayChunk { sequence, data }
    }
    pub(crate) fn snapshot(&self) -> Vec<ReplayChunk> {
        self.chunks.iter().cloned().collect()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replay_is_ordered_and_bounded() {
        let mut replay = ReplayBuffer::new(5);
        assert_eq!(replay.push(vec![1, 2, 3]).sequence, 1);
        assert_eq!(replay.push(vec![4, 5, 6]).sequence, 2);
        assert_eq!(
            replay.snapshot(),
            vec![ReplayChunk {
                sequence: 2,
                data: vec![4, 5, 6],
            },],
        );
    }
    #[test]
    fn oversized_chunk_keeps_its_tail() {
        let mut replay = ReplayBuffer::new(3);
        let live = replay.push(vec![1, 2, 3, 4, 5]);
        assert_eq!(live.data, vec![1, 2, 3, 4, 5]);
        let snapshot = replay.snapshot();
        assert_eq!(snapshot[0].sequence, live.sequence);
        assert_eq!(snapshot[0].data, vec![3, 4, 5]);
    }
}
