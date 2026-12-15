ALTER TABLE resource_ad_insertion_items
    DROP CONSTRAINT resource_ad_insertion_items_destination_path_check,
    ADD CONSTRAINT resource_ad_insertion_items_destination_path_check
        CHECK (destination_path !~ '(^|/)\.{1,2}(/|$)|^/|/$|//|^[A-Za-z]:|[[:cntrl:]]'
            AND strpos(destination_path, E'\\') = 0);
