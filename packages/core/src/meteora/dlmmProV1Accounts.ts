// DLMM Pro program 0.1.0 (mainnet until 18 Dec 2026, SDK 0.1.4): account lists of the
// instructions whose accounts changed in 0.2.0 (pool_authority added). Used to decode
// transactions sent before the upgrade.
export const DLMM_PRO_V1_ACCOUNTS: Record<string, string[]> = {
  add_liquidity: ["pool","position","nft_account","tick_array_bitmap_extension","user_token_x","user_token_y","reserve_x","reserve_y","token_x_mint","token_y_mint","signer","token_x_program","token_y_program","event_authority","program"],
  add_liquidity_by_weight: ["pool","position","nft_account","tick_array_bitmap_extension","user_token_x","user_token_y","reserve_x","reserve_y","token_x_mint","token_y_mint","signer","token_x_program","token_y_program","event_authority","program"],
  add_liquidity_imbalance: ["pool","position","nft_account","tick_array_bitmap_extension","user_token_x","user_token_y","reserve_x","reserve_y","token_x_mint","token_y_mint","signer","token_x_program","token_y_program","event_authority","program"],
  close_operator_account: ["operator","signer","rent_receiver","event_authority","program"],
  create_operator_account: ["operator","whitelisted_address","signer","payer","system_program","event_authority","program"],
  expand_position: ["pool","position","nft_account","signer","payer","system_program","event_authority","program"],
  increase_oracle_length: ["oracle","payer","system_program","event_authority","program"],
  initialize_tick_array: ["pool","tick_array","funder","system_program","event_authority","program"],
  initialize_tick_bitmap_extension: ["pool","tick_array_bitmap_extension","funder","system_program"],
  lock_permanent_position: ["pool","position","nft_account","signer","event_authority","program"],
  lock_vesting_position: ["pool","position","nft_account","signer","event_authority","program"],
  refresh_fees_and_rewards: ["pool","position","nft_account","signer","event_authority","program"],
  remove_position: ["pool","position","nft_account","signer","rent_receiver","event_authority","program"],
  set_reward_emission: ["pool","reward_vault","reward_mint","funder_token_account","funder","authority","token_program","event_authority","program"],
  update_limit_order_delegate_permission: ["limit_order","nft_account","owner","event_authority","program"],
  update_position_delegate_permission: ["position","nft_account","owner","event_authority","program"],
  update_reward_authority: ["pool","signer","new_authority","operator","event_authority","program"],
};
